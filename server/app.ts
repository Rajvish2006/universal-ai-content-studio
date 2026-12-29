import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import type Database from 'better-sqlite3';
import {
  ASSETS_DIR,
  EXPORTS_DIR,
  config,
  firebaseConfig,
  getAllowedCorsOrigins,
  isAllowedAppOrigin,
  redactSecrets,
  validateOllamaUrl,
} from './config.ts';
import { addOwnerLog, createNotification, ensureDefaultTenantForUser, ensureOwnerCloudIds, getOrInitUserSettings, nowIso, recordUsageEntry } from './db.ts';
import {
  STUDIO_ADMIN_UID,
  createAuthMiddleware,
  createWorkerAuthMiddleware,
  defaultFirebaseTokenVerifier,
  hashPassword,
  isAdminUser,
  requireAdminMiddleware,
  requireTenantRoleMiddleware,
  signMediaAccessToken,
  signStudioSessionToken,
  verifyMediaAccessToken,
  verifyPassword,
  verifySecretTextEqual,
  type AuthedRequest,
  type TokenVerifier,
  type UserRole,
} from './auth.ts';
import {
  claimCronExecutionWindow,
  completeCronExecutionWindow,
  CronAuthError,
  ensureCronTablesSync,
  getConfiguredCronKeyRing,
  verifyAndConsumeCronRequest,
} from './services/cronAuth.ts';
import { ensureQueueColumnsSync, reclaimExpiredAtomicLeases } from './services/jobQueue.ts';
import {
  ensureResourceUsageTableSync,
  listResourceUsageSummary,
} from './services/resourceGuard.ts';
import {
  computePublishContentHash,
  ensurePublishApprovalsTableSync,
  PublishApprovalError,
  recordHumanPublishApproval,
  type ApprovalDecision,
  type PublishPlatform,
} from './services/publishApproval.ts';
import { checkPostgresReady, getPostgresPool, isPostgresConfigured } from './db/pg.ts';
import { resolveDataBackendMode } from './repositories/index.ts';
import { resolveConfinedStudioFile, resolveSafePath } from './security.ts';
import {
  buildGeminiFallbackChain,
  createLlmProvider,
  generateDraftWithProviderFallback,
  generateLongFormVideoDraft,
  generateStorytellerEpisodeDraft,
  OllamaProvider,
  ProviderError,
  routeAiJsonTask,
  VALID_CHARACTER_ACTIONS,
  VALID_SCENE_EMOTIONS,
  type AiTaskKind,
  type CharacterAction,
  type SceneEmotion,
} from './services/llm.ts';
import {
  bindGeminiUsageDatabase,
  getConfiguredGeminiRpmLimit,
  getDefaultGeminiModel,
  getGeminiPauseState,
  getGeminiQuotaStatus,
  isGeminiFreeTierOnly,
} from './services/geminiGateway.ts';
import { discoverNicheTrends } from './services/research.ts';
import {
  VALID_GEMINI_TTS_VOICES,
  VALID_TTS_EFFECTS,
  buildSrtSubtitles,
  cancelRenderJobProcess,
  detectLocalOfflineTts,
  detectMediaToolchain,
  extractCaptionSegments,
  getOwnerAssetDir,
  mergeBuildParts,
  parseBuildPartsJson,
  probeMediaDuration,
  runPersistentRenderJob,
  srtToWebVtt,
  synthesizeVoiceoverPreview,
  transcribeAudioBuffer,
} from './services/media.ts';
import { deriveSceneTeachingContent, generateScenePreviewPngBuffer } from './services/visuals.ts';
import {
  CHARACTER_PRESETS,
  buildTrainedPromptBlock,
  createOllamaTrainedModel,
  exportTrainingDatasetJsonl,
  generateTrainedCharacterBlueprint,
  parseCharacterDesign,
  parseTrainingExamples,
  parseTrainingProfileRow,
  resolveEffectiveTrainingProfile,
} from './services/training.ts';
import { converseWithChannelAgent, runChannelAutomationAgent } from './services/agent.ts';
import {
  completeFacebookSdkInstagramOAuth,
  connectInstagramViaWebhook,
  connectInstagramWithServerToken,
  disconnectChannelAccount,
  getMetaOAuthDiagnostics,
  getRedirectUri,
  handleOAuthCallback,
  isLegacyDeadPort8000Redirect,
  startChannelOAuth,
  testInstagramWebhookConnection,
} from './services/oauth.ts';
import {
  getMediaStorageStatus,
  isGeminiStagedFileValid,
  isObjectStorageConfigured,
  isValidDefaultBucketUrl,
  stageVideoToGeminiDefaultFiles,
} from './services/storage.ts';
import {
  createDeterministicIdempotencyKey,
  publishToInstagramReel,
  publishToYouTube,
} from './services/publishing.ts';
import { fetchChannelAnalytics } from './services/analytics.ts';
import {
  checkConnectivityAndResume,
  getAutomationRuntimeControl,
  isSchedulerPaused,
  processNextPendingJob,
  promoteStalledLocalWorkerJobsForCloudChannels,
  runDailyWorkflowForOwner,
  setAutomationRuntimeControl,
  setSchedulerPaused,
} from './services/scheduler.ts';
import { getRuntimeState, probeOllamaModels } from './services/connectivity.ts';
import {
  cancelBatchAndJobs,
  cancelContentAndJobs,
  createRollingBatchFromTrends,
  planChannelMonth,
  resolveContentFormatSpec,
} from './services/autopilot.ts';
import {
  computeScheduleTimerSnapshot,
  getChannelLocalDayStartIso,
  isValidIanaTimeZone,
  normalizeTimezone,
} from './services/timezone.ts';
import {
  TENANT_RBAC_ROLES,
  addOrUpdateTenantMember,
  listTenantMembers,
  recordAuditLog,
  resolveTenantContext,
  type TenantRbacRole,
} from './services/tenant.ts';
import {
  completeWorkerJob,
  enqueueWorkerJob,
  failWorkerJob,
  heartbeatWorkerJob,
  leaseNextWorkerJob,
  listWorkerDevices,
  reclaimExpiredWorkerLeases,
  registerWorkerDevice,
} from './services/workerQueue.ts';
import { runContentQualityGate } from './services/qualityGate.ts';
import { ingestKnowledgeDocument, retrieveChannelRagContext } from './services/rag.ts';
import {
  buildDailyReportDigest,
  dispatchDailyReportForOwner,
  dispatchDueMorningReportsIST,
  getConfiguredReportDeliveryMode,
} from './services/reports.ts';
import {
  backupDatabaseSnapshotToR2,
  createFullDatabaseBackup,
  getWorkerAndQueueHealth,
  listBackupSnapshots,
  reconcileOrphanedQueuedVideos,
} from './services/backup.ts';
import {
  ROUTING_MODES,
  isValidRoutingModeInput,
  normalizeRoutingMode,
} from './routingMode.ts';
import {
  executeMetaDataDeletionRequest,
  getDataDeletionStatusByCode,
  hashSignedRequest,
  listRecentDataDeletionRequests,
  parseAndVerifyMetaSignedRequest,
} from './services/dataDeletion.ts';

function escapeHtmlText(input: string): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderOAuthPopupResultHtml(ok: boolean, platform: string, message: string, targetOrigin?: string): string {
  const safePayload = JSON.stringify({
    type: ok ? 'OAUTH_AUTH_SUCCESS' : 'OAUTH_AUTH_ERROR',
    platform: String(platform || ''),
    message: String(message || ''),
  })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const verifiedOrigin = targetOrigin && isAllowedAppOrigin(targetOrigin) ? targetOrigin : '';
  const serializedTargetOrigin = JSON.stringify(verifiedOrigin);
  const safePlatformTitle = escapeHtmlText(platform);
  const safeMessage = escapeHtmlText(message);
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${safePlatformTitle} OAuth</title></head>
<body style="font-family:system-ui,sans-serif;background:#090b11;color:#e6e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
  <div style="max-width:440px;background:#12151f;border:1px solid #272b38;border-radius:12px;padding:24px;text-align:center;">
    <h2 style="margin:0 0 10px;">${ok ? 'Account Connected' : 'Authorization Failed'}</h2>
    <p style="color:#a4a8b8;font-size:14px;line-height:1.5;">${safeMessage}</p>
    <p style="color:#777c8d;font-size:12px;">You may close this window if it does not close automatically.</p>
  </div>
  <script>
    try {
      if (window.opener) {
        var target = ${serializedTargetOrigin} || window.location.origin;
        window.opener.postMessage(${safePayload}, target);
        setTimeout(function() { window.close(); }, 600);
      }
    } catch (e) {}
  </script>
</body>
</html>`;
}

function renderLegalDocumentHtml(options: {
  title: string;
  subtitle: string;
  bodyHtml: string;
  contactEmail: string;
}): string {
  const safeTitle = options.title.replace(/[<>&"]/g, '');
  const safeSub = options.subtitle.replace(/[<>&"]/g, '');
  const safeEmail = options.contactEmail.replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle} — Universal AI Content Studio</title>
  <style>
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #0b0e14; color: #e6e8f0; margin: 0; padding: 32px 16px; line-height: 1.65; }
    main { max-width: 780px; margin: 0 auto; background: #131823; border: 1px solid #252c3d; border-radius: 14px; padding: 32px 28px; }
    h1 { margin: 0 0 6px; font-size: 26px; color: #ffffff; }
    .sub { margin: 0 0 24px; color: #9aa4b8; font-size: 14px; }
    h2 { margin: 24px 0 8px; font-size: 18px; color: #f3f6ff; }
    p, li { color: #c7d0e0; font-size: 15px; }
    ul { padding-left: 20px; }
    a { color: #7cb3ff; }
    nav { margin-top: 28px; padding-top: 16px; border-top: 1px solid #252c3d; display: flex; gap: 16px; flex-wrap: wrap; font-size: 14px; }
  </style>
</head>
<body>
  <main>
    <h1>${safeTitle}</h1>
    <p class="sub">${safeSub} · Contact: <a href="mailto:${safeEmail}">${safeEmail}</a></p>
    ${options.bodyHtml}
    <nav>
      <a href="/privacy">Privacy Policy</a>
      <a href="/terms">Terms of Service</a>
      <a href="/data-deletion">User Data Deletion</a>
      <a href="/">Back to Studio</a>
    </nav>
  </main>
</body>
</html>`;
}

export function createStudioApp(
  db: Database.Database,
  options?: { tokenVerifier?: TokenVerifier; fetchFn?: typeof fetch; onAutomationWakeup?: () => void },
) {
  bindGeminiUsageDatabase(db);
  const app = express();
  app.set('trust proxy', 1);
  app.use(
    helmet({
      // Allow embedding inside AI Studio preview iframe and OAuth popups while locking down content sniffing & headers
      frameguard: false,
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      contentSecurityPolicy:
        process.env.NODE_ENV === 'production'
          ? {
              useDefaults: true,
              directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'", "'unsafe-inline'", 'https://apis.google.com', 'https://connect.facebook.net', 'https://www.gstatic.com'],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
                fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
                imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
                mediaSrc: ["'self'", 'blob:', 'https:'],
                connectSrc: ["'self'", 'https:', 'wss:'],
                frameSrc: ["'self'", 'https://*.firebaseapp.com', 'https://accounts.google.com', 'https://www.facebook.com'],
                frameAncestors: ["'self'", 'https://*.ai.studio', 'https://aistudio.google.com', 'https://*.google.com'],
              },
            }
          : false,
      strictTransportSecurity:
        process.env.NODE_ENV === 'production' ? { maxAge: 31536000, includeSubDomains: true } : false,
    }),
  );

  const authRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { detail: 'Too many authentication attempts. Please wait and try again.' },
  });

  const apiRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 1200,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.path === '/health',
    message: { detail: 'Rate limit exceeded. Please slow down requests.' },
  });

  const requireAuth = createAuthMiddleware(db, options?.tokenVerifier);
  const requireWorkerAuth = createWorkerAuthMiddleware(db, options?.tokenVerifier);
  const requireAdmin = requireAdminMiddleware(db);
  const fetchFn = options?.fetchFn || fetch;

  // Exact-origin CORS allowlist (never wildcard '*' or broad PaaS domain suffixes)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    const allowed = getAllowedCorsOrigins();
    if (origin && allowed.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Bootstrap-Token, X-Cron-Secret');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      if (origin && !allowed.includes(origin)) {
        return res.status(403).end();
      }
      return res.status(204).end();
    }
    next();
  });

  app.use('/api', apiRateLimiter);
  app.use(['/api/admin/bootstrap', '/api/auth/admin-login', '/api/auth/login', '/api/auth/register', '/api/auth/password-login'], authRateLimiter);

  app.use(
    express.json({
      limit: '10mb',
      verify: (req: Request, _res: Response, buf: Buffer) => {
        if ((req.originalUrl || '').startsWith('/api/cron/')) {
          (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
        }
      },
    }),
  );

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

  // --- Public Health Route (minimal non-sensitive infrastructure probe) ---
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // --- Admin-only Diagnostics Route ---
  app.get('/api/admin/diagnostics', requireAuth, requireAdmin, async (_req, res) => {
    const toolchain = await detectMediaToolchain();
    const reportDeliveryMode = getConfiguredReportDeliveryMode();
    res.json({
      status: 'ok',
      cloud_run: config.isCloudRun,
      is_production: config.isProduction,
      firebase_configured: Boolean(firebaseConfig.projectId && firebaseConfig.apiKey),
      firestore_database_id: config.firestoreDatabaseId || '(default)',
      simulation_mode_default: config.simulationMode,
      automation_enabled_default: config.automationEnabled,
      ffmpeg_available: toolchain.ffmpegAvailable,
      nvenc_available: toolchain.nvencAvailable,
      gemini_key_configured: Boolean(config.geminiApiKey),
      gemini_model: config.geminiModel || null,
      effective_gemini_model: config.geminiModel || (config.geminiApiKey ? config.geminiAgentModel : null) || null,
      ai_mode_ready: Boolean(config.geminiApiKey || (config.ollamaUrl && config.ollamaModel)),
      ollama_configured: Boolean(config.ollamaUrl && config.ollamaModel),
      report_delivery_mode: reportDeliveryMode,
      smtp_configured: reportDeliveryMode === 'resend' || reportDeliveryMode === 'smtp',
      smtp_require_tls: config.smtpRequireTls,
      daily_report_schedule: {
        cron: config.dailyReportCron,
        timezone: config.dailyReportTimezone,
        hour: config.dailyReportHour,
        minute: config.dailyReportMinute,
      },
      app_secret_source: config.appSecretSource,
      app_secret_warning: config.appSecretWarning || null,
      media_storage_provider: config.mediaStorageProvider,
    });
  });

  // --- Public OAuth Callbacks (state cryptographically bound to owner_uid & channel_id + single-use nonce) ---
  app.get(['/api/oauth/youtube/callback', '/api/oauth/youtube/callback/'], async (req, res) => {
    try {
      const result = await handleOAuthCallback(db, 'youtube', req.query as Record<string, string>, fetchFn);
      res
        .status(200)
        .type('html')
        .send(
          renderOAuthPopupResultHtml(
            true,
            'youtube',
            `YouTube channel "${result.accountLabel}" connected.`,
            result.targetOrigin,
          ),
        );
    } catch (err) {
      const msg = redactSecrets(err);
      const errOrigin = typeof (err as { targetOrigin?: unknown })?.targetOrigin === 'string'
        ? (err as { targetOrigin: string }).targetOrigin
        : '';
      res.status(400).type('html').send(renderOAuthPopupResultHtml(false, 'youtube', msg, errOrigin));
    }
  });

  app.get(['/api/oauth/instagram/callback', '/api/oauth/instagram/callback/'], async (req, res) => {
    try {
      const result = await handleOAuthCallback(db, 'instagram', req.query as Record<string, string>, fetchFn);
      res
        .status(200)
        .type('html')
        .send(
          renderOAuthPopupResultHtml(
            true,
            'instagram',
            `Instagram professional account "${result.accountLabel}" connected.`,
            result.targetOrigin,
          ),
        );
    } catch (err) {
      const msg = redactSecrets(err);
      const errOrigin = typeof (err as { targetOrigin?: unknown })?.targetOrigin === 'string'
        ? (err as { targetOrigin: string }).targetOrigin
        : '';
      res.status(400).type('html').send(renderOAuthPopupResultHtml(false, 'instagram', msg, errOrigin));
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

  app.get('/api/auth/session', requireAuth, (req: AuthedRequest, res) => {
    const u = req.authUser!;
    const row = db
      .prepare('SELECT display_name, role, active, company FROM users WHERE uid = ?')
      .get(u.uid) as { display_name: string; role: string; active: number; company: string } | undefined;
    const isAdmin = isAdminUser(db, u);
    res.json({
      uid: u.uid,
      email: u.email,
      email_verified: u.emailVerified,
      name: row?.display_name || u.name || u.email,
      role: isAdmin ? 'admin' : row?.role || u.role || 'user',
      is_admin: isAdmin,
      auth_type: u.authType || 'firebase',
      active: row ? row.active === 1 : true,
      company: row?.company || '',
    });
  });

  // --- Admin Portal Bootstrap & Password Logins ---
  const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  app.get('/api/admin/bootstrap-status', (_req, res) => {
    const envConfigured = Boolean(config.adminPasscode);
    const tokenRequired = Boolean(config.adminBootstrapToken);
    const prodLocked = process.env.NODE_ENV === 'production' && !envConfigured && !tokenRequired;
    const existing = db
      .prepare('SELECT id FROM admin_credentials WHERE id = 1')
      .get() as { id: number } | undefined;
    res.json({
      needs_setup: !envConfigured && !existing && !prodLocked,
      env_configured: envConfigured,
      has_db_admin: Boolean(existing),
      bootstrap_token_required: tokenRequired,
      production_locked: prodLocked && !existing,
    });
  });

  app.post('/api/admin/bootstrap', (req, res) => {
    if (config.adminPasscode) {
      return res.status(409).json({
        detail: 'Admin passcode is managed via server Secrets (ADMIN_PASSCODE). Sign in with Admin Login.',
      });
    }
    if (config.adminBootstrapToken) {
      const providedToken = String(req.headers['x-bootstrap-token'] || req.body?.bootstrap_token || '').trim();
      if (!providedToken || !verifySecretTextEqual(providedToken, config.adminBootstrapToken)) {
        return res.status(403).json({
          detail: 'Valid ADMIN_BOOTSTRAP_TOKEN is required to claim administrator access.',
        });
      }
    } else if (process.env.NODE_ENV === 'production') {
      return res.status(403).json({
        detail:
          'First-run admin bootstrap is disabled in production without ADMIN_BOOTSTRAP_TOKEN or ADMIN_PASSCODE configured in Secrets.',
      });
    }
    const existing = db.prepare('SELECT id FROM admin_credentials WHERE id = 1').get();
    if (existing) {
      return res.status(409).json({
        detail: 'Administrator credentials have already been claimed. Sign in with your Admin password.',
      });
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const confirmPassword =
      typeof req.body?.confirm_password === 'string' ? req.body.confirm_password : password;
    const displayName = String(req.body?.display_name || 'Studio Administrator').trim().slice(0, 120) || 'Studio Administrator';

    if (!EMAIL_PATTERN.test(email) || email.length > 254) {
      return res.status(422).json({ detail: 'Enter a valid administrator email address.' });
    }
    if (config.adminEmail && email !== config.adminEmail) {
      return res.status(403).json({ detail: 'Bootstrap email must match the configured ADMIN_EMAIL.' });
    }
    if (password.length < 10 || password.length > 200) {
      return res.status(422).json({ detail: 'Admin password must be at least 10 characters.' });
    }
    if (password !== confirmPassword) {
      return res.status(422).json({ detail: 'Passwords do not match.' });
    }

    const passwordHash = hashPassword(password);
    const now = nowIso();
    try {
      const tx = db.transaction(() => {
        db.prepare(
          `INSERT INTO admin_credentials (id, email, display_name, password_hash, token_version, created_at, updated_at)
           VALUES (1, ?, ?, ?, 1, ?, ?)`,
        ).run(email, displayName, passwordHash, now, now);

        db.prepare(
          `INSERT INTO users (uid, email, email_verified, display_name, role, active, company, notes, auth_provider, created_by, created_at, updated_at, last_login_at)
           VALUES (?, ?, 1, ?, 'admin', 1, 'Studio Admin', 'Primary Admin Account', 'admin_password', ?, ?, ?, ?)
           ON CONFLICT(uid) DO UPDATE SET
             email = excluded.email,
             display_name = excluded.display_name,
             role = 'admin',
             active = 1,
             auth_provider = 'admin_password',
             updated_at = excluded.updated_at,
             last_login_at = excluded.last_login_at`,
        ).run(STUDIO_ADMIN_UID, email, displayName, STUDIO_ADMIN_UID, now, now, now);

        getOrInitUserSettings(db, STUDIO_ADMIN_UID);
        recordAuditLog(db, {
          actorUid: STUDIO_ADMIN_UID,
          action: 'admin_bootstrap_claimed',
          resourceType: 'admin_credentials',
          resourceId: '1',
          details: { email },
        });
      });
      tx();
    } catch {
      return res.status(409).json({ detail: 'Administrator credentials were already claimed.' });
    }

    const token = signStudioSessionToken({
      sub: STUDIO_ADMIN_UID,
      email,
      name: displayName,
      role: 'admin',
      auth_type: 'admin_password',
      tv: 1,
    });

    return res.status(201).json({
      token,
      user: {
        uid: STUDIO_ADMIN_UID,
        email,
        email_verified: true,
        name: displayName,
        role: 'admin',
        is_admin: true,
        auth_type: 'admin_password',
      },
    });
  });

  app.post('/api/auth/admin-login', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!EMAIL_PATTERN.test(email) || !password) {
      return res.status(422).json({ detail: 'Valid admin email and password are required.' });
    }

    const now = nowIso();
    if (config.adminPasscode) {
      const dbCred = db
        .prepare('SELECT email, display_name FROM admin_credentials WHERE id = 1')
        .get() as { email: string; display_name: string } | undefined;
      const expectedEmail = (config.adminEmail || dbCred?.email || 'admin@contentos.in').toLowerCase();
      if (email !== expectedEmail || !verifySecretTextEqual(password, config.adminPasscode)) {
        return res.status(401).json({ detail: 'Invalid admin email or password.' });
      }
      const displayName = dbCred?.display_name || 'Studio Administrator';
      db.prepare(
        `INSERT INTO users (uid, email, email_verified, display_name, role, active, company, auth_provider, created_by, created_at, updated_at, last_login_at)
         VALUES (?, ?, 1, ?, 'admin', 1, 'Studio Admin', 'admin_password', ?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           email = excluded.email,
           role = 'admin',
           active = 1,
           auth_provider = 'admin_password',
           updated_at = excluded.updated_at,
           last_login_at = excluded.last_login_at`,
      ).run(STUDIO_ADMIN_UID, expectedEmail, displayName, STUDIO_ADMIN_UID, now, now, now);
      getOrInitUserSettings(db, STUDIO_ADMIN_UID);

      const token = signStudioSessionToken({
        sub: STUDIO_ADMIN_UID,
        email: expectedEmail,
        name: displayName,
        role: 'admin',
        auth_type: 'admin_password',
        tv: 0,
      });
      return res.json({
        token,
        user: {
          uid: STUDIO_ADMIN_UID,
          email: expectedEmail,
          email_verified: true,
          name: displayName,
          role: 'admin',
          is_admin: true,
          auth_type: 'admin_password',
        },
      });
    }

    const cred = db
      .prepare('SELECT email, display_name, password_hash, token_version FROM admin_credentials WHERE id = 1')
      .get() as { email: string; display_name: string; password_hash: string; token_version: number } | undefined;
    if (!cred) {
      return res.status(409).json({
        detail: 'Admin credentials have not been set up yet. Complete first-time Admin Setup first.',
      });
    }
    if (email !== cred.email.toLowerCase() || !verifyPassword(password, cred.password_hash)) {
      return res.status(401).json({ detail: 'Invalid admin email or password.' });
    }

    db.prepare(
      `INSERT INTO users (uid, email, email_verified, display_name, role, active, company, auth_provider, created_by, created_at, updated_at, last_login_at)
       VALUES (?, ?, 1, ?, 'admin', 1, 'Studio Admin', 'admin_password', ?, ?, ?, ?)
       ON CONFLICT(uid) DO UPDATE SET
         email = excluded.email,
         role = 'admin',
         active = 1,
         auth_provider = 'admin_password',
         updated_at = excluded.updated_at,
         last_login_at = excluded.last_login_at`,
    ).run(STUDIO_ADMIN_UID, cred.email.toLowerCase(), cred.display_name || 'Studio Administrator', STUDIO_ADMIN_UID, now, now, now);
    getOrInitUserSettings(db, STUDIO_ADMIN_UID);

    const token = signStudioSessionToken({
      sub: STUDIO_ADMIN_UID,
      email: cred.email.toLowerCase(),
      name: cred.display_name || 'Studio Administrator',
      role: 'admin',
      auth_type: 'admin_password',
      tv: cred.token_version,
    });

    return res.json({
      token,
      user: {
        uid: STUDIO_ADMIN_UID,
        email: cred.email.toLowerCase(),
        email_verified: true,
        name: cred.display_name || 'Studio Administrator',
        role: 'admin',
        is_admin: true,
        auth_type: 'admin_password',
      },
    });
  });

  app.post('/api/auth/client-login', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!EMAIL_PATTERN.test(email) || !password) {
      return res.status(422).json({ detail: 'Valid email and password are required.' });
    }

    const row = db
      .prepare(
        `SELECT uid, email, email_verified, display_name, role, active, company, password_hash, token_version
         FROM users
         WHERE LOWER(email) = LOWER(?) AND password_hash != ''
         LIMIT 1`,
      )
      .get(email) as
      | {
          uid: string;
          email: string;
          email_verified: number;
          display_name: string;
          role: UserRole;
          active: number;
          company: string;
          password_hash: string;
          token_version: number;
        }
      | undefined;

    if (!row || !verifyPassword(password, row.password_hash)) {
      return res.status(401).json({ detail: 'Invalid email or password.' });
    }
    if (row.active !== 1) {
      return res.status(403).json({ detail: 'This account has been suspended by an administrator.' });
    }

    const now = nowIso();
    db.prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE uid = ?').run(now, now, row.uid);
    getOrInitUserSettings(db, row.uid);

    const resolvedRole: UserRole =
      row.role === 'admin' || row.role === 'creator' || row.role === 'viewer' ? row.role : 'user';
    const token = signStudioSessionToken({
      sub: row.uid,
      email: row.email.toLowerCase(),
      name: row.display_name || row.email,
      role: resolvedRole,
      auth_type: 'client_password',
      tv: row.token_version || 1,
    });

    return res.json({
      token,
      user: {
        uid: row.uid,
        email: row.email.toLowerCase(),
        email_verified: Boolean(row.email_verified),
        name: row.display_name || row.email,
        role: resolvedRole,
        is_admin: resolvedRole === 'admin',
        auth_type: 'client_password',
        company: row.company || '',
      },
    });
  });

  // --- Admin Account & Client Login Management (Strictly Admin-Gated) ---
  function getConnectedOauthPlatformsByOwner(uid: string): string[] {
    return (
      db
        .prepare("SELECT DISTINCT platform FROM platform_accounts WHERE owner_uid = ? AND connected = 1")
        .all(uid) as Array<{ platform: string }>
    ).map((r) => r.platform);
  }

  function getSanitizedAccountByUid(uid: string) {
    const r = db
      .prepare(
        `SELECT u.uid, u.email, u.email_verified, u.display_name, u.role, u.active,
                u.company, u.phone, u.notes, u.auth_provider, u.created_by, u.created_at, u.updated_at, u.last_login_at,
                CASE WHEN u.password_hash != '' THEN 1 ELSE 0 END AS has_password_login,
                (SELECT COUNT(*) FROM channels c WHERE c.owner_uid = u.uid) AS channels_count,
                (SELECT COUNT(*) FROM content_projects cp WHERE cp.owner_uid = u.uid) AS drafts_count,
                (SELECT COUNT(*) FROM content_projects cp WHERE cp.owner_uid = u.uid AND (cp.rendered_path IS NOT NULL OR cp.staged_video_url IS NOT NULL)) AS rendered_count,
                (SELECT COUNT(*) FROM published_posts pp WHERE pp.owner_uid = u.uid) AS published_count
         FROM users u
         WHERE u.uid = ?`,
      )
      .get(uid) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      uid: String(r.uid),
      email: String(r.email || ''),
      email_verified: Boolean(r.email_verified),
      display_name: String(r.display_name || ''),
      role: String(r.role || 'user'),
      active: Boolean(r.active),
      company: String(r.company || ''),
      phone: String(r.phone || ''),
      notes: String(r.notes || ''),
      auth_provider: String(r.auth_provider || 'firebase'),
      oauth_platforms: getConnectedOauthPlatformsByOwner(String(r.uid)),
      created_by: String(r.created_by || ''),
      has_password_login: Boolean(r.has_password_login),
      channels_count: Number(r.channels_count || 0),
      drafts_count: Number(r.drafts_count || 0),
      rendered_count: Number(r.rendered_count || 0),
      published_count: Number(r.published_count || 0),
      created_at: String(r.created_at || ''),
      updated_at: String(r.updated_at || ''),
      last_login_at: r.last_login_at ? String(r.last_login_at) : null,
    };
  }

  app.get('/api/admin/overview', requireAuth, requireAdmin, (_req, res) => {
    const nowMs = Date.now();
    const cutoff24h = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    const cutoff7d = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();

    const totalAccounts = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
    const activeAccounts = (db.prepare('SELECT COUNT(*) as c FROM users WHERE active = 1').get() as { c: number }).c;
    const suspendedAccounts = (db.prepare('SELECT COUNT(*) as c FROM users WHERE active = 0').get() as { c: number }).c;
    const adminAccounts = (db.prepare("SELECT COUNT(*) as c FROM users WHERE role = 'admin'").get() as { c: number }).c;

    const oauthSignups = (
      db
        .prepare("SELECT COUNT(*) as c FROM users WHERE auth_provider IN ('google.com', 'oauth', 'apple.com', 'github.com')")
        .get() as { c: number }
    ).c;
    const adminCreatedAccounts = (
      db
        .prepare("SELECT COUNT(*) as c FROM users WHERE auth_provider = 'client_password' OR (created_by != '' AND uid != ? AND password_hash != '')")
        .get(STUDIO_ADMIN_UID) as { c: number }
    ).c;
    const emailSignups = (
      db
        .prepare(
          "SELECT COUNT(*) as c FROM users WHERE uid != ? AND auth_provider IN ('password', 'firebase') AND auth_provider != 'client_password' AND (created_by = '' OR password_hash = '')",
        )
        .get(STUDIO_ADMIN_UID) as { c: number }
    ).c;

    const activeLast24h = (
      db.prepare('SELECT COUNT(*) as c FROM users WHERE last_login_at IS NOT NULL AND last_login_at >= ?').get(cutoff24h) as { c: number }
    ).c;
    const activeLast7d = (
      db.prepare('SELECT COUNT(*) as c FROM users WHERE last_login_at IS NOT NULL AND last_login_at >= ?').get(cutoff7d) as { c: number }
    ).c;

    const totalChannels = (db.prepare('SELECT COUNT(*) as c FROM channels').get() as { c: number }).c;
    const connectedOauthChannels = (
      db.prepare('SELECT COUNT(*) as c FROM platform_accounts WHERE connected = 1').get() as { c: number }
    ).c;
    const youtubeConnectedCount = (
      db.prepare("SELECT COUNT(*) as c FROM platform_accounts WHERE connected = 1 AND platform = 'youtube'").get() as { c: number }
    ).c;
    const instagramConnectedCount = (
      db.prepare("SELECT COUNT(*) as c FROM platform_accounts WHERE connected = 1 AND platform = 'instagram'").get() as { c: number }
    ).c;
    const totalDrafts = (db.prepare('SELECT COUNT(*) as c FROM content_projects').get() as { c: number }).c;
    const totalRenderedVideos = (
      db
        .prepare('SELECT COUNT(*) as c FROM content_projects WHERE rendered_path IS NOT NULL OR staged_video_url IS NOT NULL')
        .get() as { c: number }
    ).c;
    const totalPublished = (db.prepare('SELECT COUNT(*) as c FROM published_posts').get() as { c: number }).c;
    const cred = db
      .prepare('SELECT email, display_name, updated_at FROM admin_credentials WHERE id = 1')
      .get() as { email: string; display_name: string; updated_at: string } | undefined;

    res.json({
      total_accounts: totalAccounts,
      active_accounts: activeAccounts,
      suspended_accounts: suspendedAccounts,
      admin_accounts: adminAccounts,
      oauth_signups: oauthSignups,
      email_signups: emailSignups,
      admin_created_accounts: adminCreatedAccounts,
      active_last_24h: activeLast24h,
      active_last_7d: activeLast7d,
      connected_oauth_channels: connectedOauthChannels,
      youtube_connected_count: youtubeConnectedCount,
      instagram_connected_count: instagramConnectedCount,
      total_channels: totalChannels,
      total_drafts: totalDrafts,
      total_rendered_videos: totalRenderedVideos,
      total_published: totalPublished,
      admin_credential_email: config.adminEmail || cred?.email || '',
      admin_credential_name: cred?.display_name || 'Studio Administrator',
      admin_credential_updated_at: cred?.updated_at || null,
      env_override_active: Boolean(config.adminPasscode),
      has_db_admin: Boolean(cred),
    });
  });

  app.get('/api/admin/accounts', requireAuth, requireAdmin, (_req, res) => {
    const connectedRows = db
      .prepare('SELECT owner_uid, platform FROM platform_accounts WHERE connected = 1')
      .all() as Array<{ owner_uid: string; platform: string }>;
    const platformsByOwner = new Map<string, Set<string>>();
    for (const row of connectedRows) {
      const set = platformsByOwner.get(row.owner_uid) || new Set<string>();
      set.add(row.platform);
      platformsByOwner.set(row.owner_uid, set);
    }

    const rows = db
      .prepare(
        `SELECT u.uid, u.email, u.email_verified, u.display_name, u.role, u.active,
                u.company, u.phone, u.notes, u.auth_provider, u.created_by, u.created_at, u.updated_at, u.last_login_at,
                CASE WHEN u.password_hash != '' THEN 1 ELSE 0 END AS has_password_login,
                (SELECT COUNT(*) FROM channels c WHERE c.owner_uid = u.uid) AS channels_count,
                (SELECT COUNT(*) FROM content_projects cp WHERE cp.owner_uid = u.uid) AS drafts_count,
                (SELECT COUNT(*) FROM content_projects cp WHERE cp.owner_uid = u.uid AND (cp.rendered_path IS NOT NULL OR cp.staged_video_url IS NOT NULL)) AS rendered_count,
                (SELECT COUNT(*) FROM published_posts pp WHERE pp.owner_uid = u.uid) AS published_count
         FROM users u
         ORDER BY CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END, u.created_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;

    res.json(
      rows.map((r) => {
        const uidStr = String(r.uid);
        return {
          uid: uidStr,
          email: String(r.email || ''),
          email_verified: Boolean(r.email_verified),
          display_name: String(r.display_name || ''),
          role: String(r.role || 'user'),
          active: Boolean(r.active),
          company: String(r.company || ''),
          phone: String(r.phone || ''),
          notes: String(r.notes || ''),
          auth_provider: String(r.auth_provider || 'firebase'),
          oauth_platforms: Array.from(platformsByOwner.get(uidStr) || []),
          created_by: String(r.created_by || ''),
          has_password_login: Boolean(r.has_password_login),
          channels_count: Number(r.channels_count || 0),
          drafts_count: Number(r.drafts_count || 0),
          rendered_count: Number(r.rendered_count || 0),
          published_count: Number(r.published_count || 0),
          created_at: String(r.created_at || ''),
          updated_at: String(r.updated_at || ''),
          last_login_at: r.last_login_at ? String(r.last_login_at) : null,
        };
      }),
    );
  });

  app.post('/api/admin/accounts', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const displayName = String(req.body?.display_name || '').trim().slice(0, 120);
    const password = String(req.body?.password || '');
    const roleRaw = String(req.body?.role || 'user').trim().toLowerCase();
    const role: UserRole =
      roleRaw === 'admin' || roleRaw === 'creator' || roleRaw === 'viewer' ? roleRaw : 'user';
    const company = String(req.body?.company || '').trim().slice(0, 160);
    const phone = String(req.body?.phone || '').trim().slice(0, 50);
    const notes = String(req.body?.notes || '').trim().slice(0, 1000);
    const active = req.body?.active !== false;

    if (!displayName || displayName.length < 2) {
      return res.status(422).json({ detail: 'Client or user name must be at least 2 characters.' });
    }
    if (!EMAIL_PATTERN.test(email) || email.length > 254) {
      return res.status(422).json({ detail: 'Valid login email address is required.' });
    }
    if (password.length < 8 || password.length > 200) {
      return res.status(422).json({ detail: 'Initial login password must be at least 8 characters.' });
    }

    const conflict = db
      .prepare('SELECT uid FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1')
      .get(email) as { uid: string } | undefined;
    if (conflict) {
      return res.status(409).json({ detail: 'An account with this email already exists.' });
    }

    const newUid = `cli_${crypto.randomBytes(10).toString('hex')}`;
    const passwordHash = hashPassword(password);
    const now = nowIso();

    db.prepare(
      `INSERT INTO users (
         uid, email, email_verified, display_name, role, active, company, phone, notes,
         auth_provider, password_hash, token_version, created_by, created_at, updated_at
       ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 'client_password', ?, 1, ?, ?, ?)`,
    ).run(
      newUid,
      email,
      displayName,
      role,
      active ? 1 : 0,
      company,
      phone,
      notes,
      passwordHash,
      req.authUser!.uid,
      now,
      now,
    );
    getOrInitUserSettings(db, newUid);
    addOwnerLog(db, req.authUser!.uid, 'admin', `Created ${role} account for ${email} (${newUid}).`);

    return res.status(201).json(getSanitizedAccountByUid(newUid));
  });

  app.patch('/api/admin/accounts/:uid', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const targetUid = String(req.params.uid || '').trim();
    const existing = db
      .prepare('SELECT uid, email, role, active, token_version FROM users WHERE uid = ?')
      .get(targetUid) as
      | { uid: string; email: string; role: UserRole; active: number; token_version: number }
      | undefined;
    if (!existing) {
      return res.status(404).json({ detail: 'Account not found.' });
    }

    if (targetUid === req.authUser!.uid) {
      if (req.body?.active === false) {
        return res.status(400).json({ detail: 'You cannot suspend your own active administrator account.' });
      }
      if (typeof req.body?.role === 'string' && req.body.role.toLowerCase() !== 'admin') {
        return res.status(400).json({ detail: 'You cannot remove admin privileges from your own session.' });
      }
    }

    const updates: string[] = [];
    const params: unknown[] = [];
    let bumpTokenVersion = false;

    if (typeof req.body?.display_name === 'string') {
      const name = req.body.display_name.trim().slice(0, 120);
      if (name.length < 2) {
        return res.status(422).json({ detail: 'Name must be at least 2 characters.' });
      }
      updates.push('display_name = ?');
      params.push(name);
    }
    if (typeof req.body?.email === 'string') {
      const email = req.body.email.trim().toLowerCase();
      if (!EMAIL_PATTERN.test(email) || email.length > 254) {
        return res.status(422).json({ detail: 'Enter a valid email address.' });
      }
      if (email !== existing.email.toLowerCase()) {
        const dup = db
          .prepare('SELECT uid FROM users WHERE LOWER(email) = LOWER(?) AND uid != ? LIMIT 1')
          .get(email, targetUid);
        if (dup) {
          return res.status(409).json({ detail: 'Another account already uses this email.' });
        }
        updates.push('email = ?');
        params.push(email);
      }
    }
    if (typeof req.body?.role === 'string') {
      const roleRaw = req.body.role.trim().toLowerCase();
      if (!['admin', 'creator', 'viewer', 'user'].includes(roleRaw)) {
        return res.status(422).json({ detail: 'Role must be user, creator, viewer, or admin.' });
      }
      updates.push('role = ?');
      params.push(roleRaw);
    }
    if (typeof req.body?.company === 'string') {
      updates.push('company = ?');
      params.push(req.body.company.trim().slice(0, 160));
    }
    if (typeof req.body?.phone === 'string') {
      updates.push('phone = ?');
      params.push(req.body.phone.trim().slice(0, 50));
    }
    if (typeof req.body?.notes === 'string') {
      updates.push('notes = ?');
      params.push(req.body.notes.trim().slice(0, 1000));
    }
    if (typeof req.body?.active === 'boolean') {
      updates.push('active = ?');
      params.push(req.body.active ? 1 : 0);
      if (!req.body.active) {
        bumpTokenVersion = true;
      }
    }
    if (typeof req.body?.new_password === 'string' && req.body.new_password.length > 0) {
      if (req.body.new_password.length < 8 || req.body.new_password.length > 200) {
        return res.status(422).json({ detail: 'New password must be at least 8 characters.' });
      }
      updates.push('password_hash = ?', 'email_verified = 1');
      params.push(hashPassword(req.body.new_password));
      bumpTokenVersion = true;
    }

    if (bumpTokenVersion) {
      updates.push('token_version = token_version + 1');
    }

    if (updates.length > 0) {
      updates.push('updated_at = ?');
      params.push(nowIso(), targetUid);
      db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE uid = ?`).run(...params);
      addOwnerLog(db, req.authUser!.uid, 'admin', `Updated account ${targetUid}.`);
    }

    res.json(getSanitizedAccountByUid(targetUid));
  });

  app.delete('/api/admin/accounts/:uid', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const targetUid = String(req.params.uid || '').trim();
    if (targetUid === req.authUser!.uid || targetUid === STUDIO_ADMIN_UID) {
      return res.status(400).json({ detail: 'Primary or currently signed-in admin account cannot be deleted.' });
    }
    const existing = db.prepare('SELECT uid, email FROM users WHERE uid = ?').get(targetUid) as
      | { uid: string; email: string }
      | undefined;
    if (!existing) {
      return res.status(404).json({ detail: 'Account not found.' });
    }

    const connectedChannels = db
      .prepare('SELECT channel_id FROM platform_accounts WHERE owner_uid = ? AND connected = 1')
      .all(targetUid) as Array<{ channel_id: number }>;
    for (const row of connectedChannels) {
      await disconnectChannelAccount(db, targetUid, row.channel_id).catch(() => {});
    }

    const safeUid = targetUid.replace(/[^a-zA-Z0-9_-]/g, '_');
    const userAssetDir = resolveSafePath(ASSETS_DIR, path.join(ASSETS_DIR, safeUid));
    const userExportDir = resolveSafePath(EXPORTS_DIR, path.join(EXPORTS_DIR, safeUid));
    fs.rmSync(userAssetDir, { recursive: true, force: true });
    fs.rmSync(userExportDir, { recursive: true, force: true });

    const tx = db.transaction(() => {
      db.prepare('DELETE FROM analytics_snapshots WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM agent_messages WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM agent_runs WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM published_posts WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM publishing_jobs WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM media_assets WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM content_projects WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM trends WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM platform_accounts WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM oauth_nonces WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM channels WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM ai_training_profiles WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM niches WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM system_logs WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM user_settings WHERE owner_uid = ?').run(targetUid);
      db.prepare('DELETE FROM users WHERE uid = ?').run(targetUid);
    });
    tx();
    addOwnerLog(db, req.authUser!.uid, 'admin', `Deleted account ${existing.email} (${targetUid}).`);

    res.json({ deleted: true, uid: targetUid });
  });

  app.post('/api/admin/credentials', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const currentPassword = String(req.body?.current_password || '');
    const newPassword = String(req.body?.new_password || '');
    const displayName = String(req.body?.display_name || 'Studio Administrator').trim().slice(0, 120) || 'Studio Administrator';

    if (!EMAIL_PATTERN.test(email) || email.length > 254) {
      return res.status(422).json({ detail: 'Valid administrator email address is required.' });
    }
    if (newPassword.length < 8 || newPassword.length > 200) {
      return res.status(422).json({ detail: 'New admin password must be at least 8 characters.' });
    }

    const existingCred = db
      .prepare('SELECT email, password_hash, token_version FROM admin_credentials WHERE id = 1')
      .get() as { email: string; password_hash: string; token_version: number } | undefined;

    if (req.authUser!.authType === 'admin_password' && existingCred && !config.adminPasscode) {
      if (!currentPassword || !verifyPassword(currentPassword, existingCred.password_hash)) {
        return res.status(401).json({ detail: 'Current admin password is incorrect.' });
      }
    }

    const newHash = hashPassword(newPassword);
    const nextTv = (existingCred?.token_version || 0) + 1;
    const now = nowIso();

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO admin_credentials (id, email, display_name, password_hash, token_version, created_at, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           email = excluded.email,
           display_name = excluded.display_name,
           password_hash = excluded.password_hash,
           token_version = excluded.token_version,
           updated_at = excluded.updated_at`,
      ).run(email, displayName, newHash, nextTv, now, now);

      db.prepare(
        `INSERT INTO users (uid, email, email_verified, display_name, role, active, company, created_by, created_at, updated_at)
         VALUES (?, ?, 1, ?, 'admin', 1, 'Studio Admin', ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           email = excluded.email,
           display_name = excluded.display_name,
           role = 'admin',
           active = 1,
           updated_at = excluded.updated_at`,
      ).run(STUDIO_ADMIN_UID, email, displayName, req.authUser!.uid, now, now);
    });
    tx();
    addOwnerLog(db, req.authUser!.uid, 'admin', `Updated Studio admin credentials for ${email}.`);

    const refreshedToken =
      req.authUser!.authType === 'admin_password' && !config.adminPasscode
        ? signStudioSessionToken({
            sub: STUDIO_ADMIN_UID,
            email,
            name: displayName,
            role: 'admin',
            auth_type: 'admin_password',
            tv: nextTv,
          })
        : null;

    res.json({
      updated: true,
      email,
      display_name: displayName,
      env_override_active: Boolean(config.adminPasscode),
      token: refreshedToken,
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
      db.prepare('DELETE FROM ai_training_profiles WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM niches WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM system_logs WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM user_settings WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM users WHERE uid = ?').run(uid);
    });
    tx();

    res.json({ deleted: true });
  });

  // --- AI Models & Capabilities ---
  app.get('/api/ai/status', requireAuth, (_req: AuthedRequest, res) => {
    const quota = getGeminiQuotaStatus(db);
    res.json({
      provider: 'gemini',
      ...quota,
    });
  });

  app.get('/api/ai/models', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const providerName = String(req.query.provider || userSettings.llm_provider || 'gemini').toLowerCase() as
      | 'gemini'
      | 'ollama';
    if (providerName !== 'gemini' && providerName !== 'ollama') {
      return res.status(422).json({ detail: 'provider must be gemini or ollama' });
    }
    if (providerName === 'ollama' && !config.enableLegacyOllama) {
      return res.status(503).json({
        detail: 'Legacy Ollama is disabled in this environment. Use Gemini Cloud AI instead.',
        code: 'LEGACY_OLLAMA_DISABLED',
        models: [],
      });
    }
    try {
      const freeTierOnly = isGeminiFreeTierOnly(Boolean(userSettings.free_tier_only));
      const effectiveGeminiModel = (userSettings.gemini_model || getDefaultGeminiModel()).trim();
      const provider = createLlmProvider(providerName, {
        geminiModel: effectiveGeminiModel,
        ollamaUrl: userSettings.ollama_url,
        ollamaModel: userSettings.ollama_model,
      });
      const models = await provider.listModels({ freeTierOnly });
      res.json({
        provider: providerName,
        free_tier_only: freeTierOnly,
        configured_model: providerName === 'gemini' ? effectiveGeminiModel : userSettings.ollama_model || config.ollamaModel,
        ollama_url: userSettings.ollama_url || config.ollamaUrl,
        legacy_ollama_enabled: Boolean(config.enableLegacyOllama),
        models,
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        return res.status(err.status).json({ detail: err.message, code: err.code, models: [] });
      }
      return res.status(502).json({ detail: redactSecrets(err), models: [] });
    }
  });

  app.post('/api/ai/ollama/test', requireAuth, async (req: AuthedRequest, res) => {
    if (!config.enableLegacyOllama) {
      return res.status(503).json({
        ok: false,
        code: 'LEGACY_OLLAMA_DISABLED',
        detail: 'Legacy local Ollama testing is disabled in production/cloud mode (Gemini Cloud AI is active).',
        models: [],
      });
    }
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const rawUrl =
      typeof req.body?.ollama_url === 'string'
        ? req.body.ollama_url.trim()
        : userSettings.ollama_url || config.ollamaUrl;
    const rawModel =
      typeof req.body?.ollama_model === 'string'
        ? req.body.ollama_model.trim()
        : userSettings.ollama_model || config.ollamaModel;

    if (!rawUrl) {
      return res.status(400).json({
        ok: false,
        code: 'MISSING_OLLAMA_URL',
        detail:
          'Paste your Ollama tunnel URL (e.g. https://...trycloudflare.com) or local Ollama URL first.',
        models: [],
      });
    }

    let normalizedUrl = '';
    try {
      normalizedUrl = validateOllamaUrl(rawUrl);
    } catch (err) {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_OLLAMA_URL',
        detail: err instanceof Error ? err.message : 'Invalid Ollama URL.',
        models: [],
      });
    }

    try {
      const provider = new OllamaProvider(normalizedUrl, rawModel);
      const report = await provider.testConnection();
      return res.json({
        ok: true,
        normalized_url: report.normalizedUrl,
        models: report.models,
        resolved_model: report.resolvedModel,
        latency_ms: report.latencyMs,
        warning: report.warning,
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        return res.status(err.status).json({
          ok: false,
          code: err.code,
          detail: err.message,
          normalized_url: normalizedUrl,
          models: [],
        });
      }
      return res.status(502).json({
        ok: false,
        code: 'PROVIDER_OUTAGE',
        detail: redactSecrets(err),
        normalized_url: normalizedUrl,
        models: [],
      });
    }
  });

  app.post('/api/ai/tts/preview', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const rawText = String(
      req.body?.text ||
        'Here is how our Studio masters your AI voiceover clearly, with crisp presence and zero clipping.',
    )
      .trim()
      .slice(0, 450);
    if (rawText.length < 3) {
      return res.status(422).json({ detail: 'Enter at least 3 characters of sample text to preview voiceover.' });
    }
    const ttsVoice =
      typeof req.body?.tts_voice === 'string' &&
      VALID_GEMINI_TTS_VOICES.includes(req.body.tts_voice as (typeof VALID_GEMINI_TTS_VOICES)[number])
        ? req.body.tts_voice
        : userSettings.tts_voice || 'Kore';
    const ttsEffect =
      typeof req.body?.tts_effect === 'string' &&
      VALID_TTS_EFFECTS.includes(req.body.tts_effect as (typeof VALID_TTS_EFFECTS)[number])
        ? req.body.tts_effect
        : userSettings.tts_effect || 'studio';
    const providerOverride =
      req.body?.tts_provider === 'elevenlabs'
        ? 'elevenlabs'
        : req.body?.tts_provider === 'gemini'
          ? 'gemini'
          : userSettings.tts_provider === 'elevenlabs'
            ? 'elevenlabs'
            : 'gemini';

    try {
      const result = await synthesizeVoiceoverPreview({
        text: rawText,
        voiceName: ttsVoice,
        ttsEffect,
        styleTone: typeof req.body?.tone === 'string' ? req.body.tone : undefined,
        providerOverride,
      });
      res.json({
        audio_base64: result.base64Audio,
        audio_mime: result.mimeType,
        tts_voice: ttsVoice,
        tts_effect: result.effect,
        duration_seconds: result.durationSeconds,
      });
    } catch (err) {
      const status = (err as { status?: number })?.status || 422;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  // --- AI Model Training & Character Design Studio ---
  app.get('/api/training/profiles', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const rows = db
      .prepare('SELECT * FROM ai_training_profiles WHERE owner_uid = ? ORDER BY updated_at DESC, id DESC')
      .all(uid) as Array<Record<string, unknown>>;
    res.json({
      active_training_profile_id: userSettings.active_training_profile_id ?? null,
      presets: CHARACTER_PRESETS,
      profiles: rows.map((r) => parseTrainingProfileRow(r)),
    });
  });

  app.post('/api/training/profiles/auto-design', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const goal = String(req.body?.goal || '').trim();
    if (goal.length < 4) {
      return res.status(422).json({ detail: 'Describe the character or style you want to train (min 4 chars).' });
    }
    const targetType = ['character_and_script', 'character_design', 'writing_style', 'channel_persona'].includes(
      String(req.body?.target_type),
    )
      ? (String(req.body.target_type) as 'character_and_script' | 'character_design' | 'writing_style' | 'channel_persona')
      : 'character_and_script';
    const provider = req.body?.provider === 'ollama' ? 'ollama' : req.body?.provider === 'gemini' ? 'gemini' : userSettings.llm_provider === 'ollama' ? 'ollama' : 'gemini';

    try {
      const blueprint = await generateTrainedCharacterBlueprint({
        goal,
        targetType,
        provider,
        model: typeof req.body?.model === 'string' ? req.body.model : userSettings.gemini_model,
        ollamaUrl: userSettings.ollama_url || config.ollamaUrl,
        ollamaModel: userSettings.ollama_model || config.ollamaModel,
        freeTierOnly: Boolean(userSettings.free_tier_only),
      });
      res.json(blueprint);
    } catch (err) {
      if (err instanceof ProviderError) {
        return res.status(err.status).json({ detail: err.message, code: err.code });
      }
      return res.status(502).json({ detail: redactSecrets(err) });
    }
  });

  app.post('/api/training/profiles', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    getOrInitUserSettings(db, uid);
    const name = String(req.body?.name || '').trim().slice(0, 80);
    if (name.length < 2) {
      return res.status(422).json({ detail: 'Training profile name must be at least 2 characters.' });
    }
    const targetType = ['character_and_script', 'character_design', 'writing_style', 'channel_persona'].includes(
      String(req.body?.target_type),
    )
      ? String(req.body.target_type)
      : 'character_and_script';
    const baseProvider = req.body?.base_provider === 'ollama' ? 'ollama' : 'gemini';
    const baseModel = String(req.body?.base_model || '').trim().slice(0, 120);
    const systemInstructions = String(req.body?.system_instructions || '').trim().slice(0, 3000);
    const styleRules = String(req.body?.style_rules || '').trim().slice(0, 2000);
    const examples = parseTrainingExamples(req.body?.sample_examples);
    const charDesign = parseCharacterDesign(req.body?.character_design, name);
    const now = nowIso();

    const info = db
      .prepare(
        `INSERT INTO ai_training_profiles (
           owner_uid, name, target_type, base_provider, base_model,
           system_instructions, style_rules, sample_examples_json, character_design_json,
           ollama_custom_model, last_trained_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)`,
      )
      .run(
        uid,
        name,
        targetType,
        baseProvider,
        baseModel,
        systemInstructions,
        styleRules,
        JSON.stringify(examples),
        JSON.stringify(charDesign),
        now,
        now,
        now,
      );

    const profileId = Number(info.lastInsertRowid);
    if (req.body?.set_active === true) {
      db.prepare('UPDATE user_settings SET active_training_profile_id = ?, presenter_mode = ?, updated_at = ? WHERE owner_uid = ?').run(
        profileId,
        charDesign.presenterMode,
        now,
        uid,
      );
    }
    addOwnerLog(db, uid, 'training', `Created AI training & character profile "${name}" (#${profileId}).`);
    const createdRow = db.prepare('SELECT * FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').get(profileId, uid) as Record<string, unknown>;
    res.status(201).json(parseTrainingProfileRow(createdRow));
  });

  app.patch('/api/training/profiles/:id', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const profileId = Number(req.params.id);
    const existing = db
      .prepare('SELECT * FROM ai_training_profiles WHERE id = ? AND owner_uid = ?')
      .get(profileId, uid) as Record<string, unknown> | undefined;
    if (!existing) return res.status(404).json({ detail: 'AI training profile not found' });

    const updates: string[] = [];
    const params: unknown[] = [];

    if (typeof req.body?.name === 'string') {
      const nm = req.body.name.trim().slice(0, 80);
      if (nm.length < 2) return res.status(422).json({ detail: 'Name must be at least 2 characters.' });
      updates.push('name = ?');
      params.push(nm);
    }
    if (['character_and_script', 'character_design', 'writing_style', 'channel_persona'].includes(String(req.body?.target_type))) {
      updates.push('target_type = ?');
      params.push(String(req.body.target_type));
    }
    if (req.body?.base_provider === 'gemini' || req.body?.base_provider === 'ollama') {
      updates.push('base_provider = ?');
      params.push(req.body.base_provider);
    }
    if (typeof req.body?.base_model === 'string') {
      updates.push('base_model = ?');
      params.push(req.body.base_model.trim().slice(0, 120));
    }
    if (typeof req.body?.system_instructions === 'string') {
      updates.push('system_instructions = ?');
      params.push(req.body.system_instructions.trim().slice(0, 3000));
    }
    if (typeof req.body?.style_rules === 'string') {
      updates.push('style_rules = ?');
      params.push(req.body.style_rules.trim().slice(0, 2000));
    }
    if (req.body?.sample_examples !== undefined) {
      updates.push('sample_examples_json = ?');
      params.push(JSON.stringify(parseTrainingExamples(req.body.sample_examples)));
    }
    let parsedChar = parseTrainingProfileRow(existing).character_design;
    if (req.body?.character_design && typeof req.body.character_design === 'object') {
      parsedChar = parseCharacterDesign(req.body.character_design, String(existing.name || 'Alex'));
      updates.push('character_design_json = ?');
      params.push(JSON.stringify(parsedChar));
    }

    const now = nowIso();
    if (updates.length > 0) {
      updates.push('last_trained_at = ?', 'updated_at = ?');
      params.push(now, now, profileId, uid);
      db.prepare(`UPDATE ai_training_profiles SET ${updates.join(', ')} WHERE id = ? AND owner_uid = ?`).run(...params);
    }
    if (req.body?.set_active === true) {
      db.prepare('UPDATE user_settings SET active_training_profile_id = ?, presenter_mode = ?, updated_at = ? WHERE owner_uid = ?').run(
        profileId,
        parsedChar.presenterMode,
        now,
        uid,
      );
    }
    const updatedRow = db.prepare('SELECT * FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').get(profileId, uid) as Record<string, unknown>;
    res.json(parseTrainingProfileRow(updatedRow));
  });

  app.delete('/api/training/profiles/:id', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const profileId = Number(req.params.id);
    const existing = db.prepare('SELECT id FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').get(profileId, uid);
    if (!existing) return res.status(404).json({ detail: 'AI training profile not found' });

    const tx = db.transaction(() => {
      db.prepare('UPDATE user_settings SET active_training_profile_id = NULL WHERE owner_uid = ? AND active_training_profile_id = ?').run(uid, profileId);
      db.prepare('UPDATE channels SET training_profile_id = NULL WHERE owner_uid = ? AND training_profile_id = ?').run(uid, profileId);
      db.prepare('UPDATE content_projects SET training_profile_id = NULL WHERE owner_uid = ? AND training_profile_id = ?').run(uid, profileId);
      db.prepare('DELETE FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').run(profileId, uid);
    });
    tx();
    res.json({ deleted: true, id: profileId });
  });

  app.post('/api/training/profiles/:id/train-ollama', requireAuth, async (req: AuthedRequest, res) => {
    if (!config.enableLegacyOllama) {
      return res.status(503).json({
        detail: 'Legacy Ollama model training is disabled in cloud/production mode.',
        code: 'LEGACY_OLLAMA_DISABLED',
      });
    }
    const uid = req.authUser!.uid;
    const profileId = Number(req.params.id);
    const row = db
      .prepare('SELECT * FROM ai_training_profiles WHERE id = ? AND owner_uid = ?')
      .get(profileId, uid) as Record<string, unknown> | undefined;
    if (!row) return res.status(404).json({ detail: 'AI training profile not found' });

    const profile = parseTrainingProfileRow(row);
    const userSettings = getOrInitUserSettings(db, uid);
    const ollamaUrl = String(req.body?.ollama_url || userSettings.ollama_url || config.ollamaUrl || '').trim();
    const baseModel = String(req.body?.base_model || profile.base_model || userSettings.ollama_model || config.ollamaModel || 'llama3.2:latest').trim();
    const customModelName = String(
      req.body?.custom_model_name ||
        profile.ollama_custom_model ||
        `creator-${profile.character_design.characterName.toLowerCase().replace(/[^a-z0-9]/g, '') || 'custom'}-v1`,
    ).trim();

    try {
      const result = await createOllamaTrainedModel({
        ollamaUrl,
        baseModel,
        customModelName,
        profile: {
          system_instructions: profile.system_instructions,
          style_rules: profile.style_rules,
          sample_examples: profile.sample_examples,
          character_design: profile.character_design,
        },
        fetchFn,
      });
      const now = nowIso();
      db.prepare(
        'UPDATE ai_training_profiles SET ollama_custom_model = ?, base_model = ?, last_trained_at = ?, updated_at = ? WHERE id = ? AND owner_uid = ?',
      ).run(result.model, baseModel, now, now, profileId, uid);
      addOwnerLog(db, uid, 'training', `Trained custom Ollama model "${result.model}" from base "${baseModel}".`);
      const updated = db.prepare('SELECT * FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').get(profileId, uid) as Record<string, unknown>;
      res.json({
        trained_model: result.model,
        status: result.status,
        profile: parseTrainingProfileRow(updated),
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        return res.status(err.status).json({ detail: err.message, code: err.code });
      }
      return res.status(502).json({ detail: redactSecrets(err) });
    }
  });

  // --- Dashboard (Real Owner-Scoped Counts Only) ---
  app.get('/api/dashboard', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const activeTz = normalizeTimezone(userSettings.timezone, config.timezone);
    const localDayStartIso = getChannelLocalDayStartIso(activeTz);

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
        .prepare('SELECT COUNT(*) as c FROM published_posts WHERE owner_uid = ? AND published_at >= ?')
        .get(uid, localDayStartIso) as { c: number }
    ).c;

    res.json({
      total_channels: totalChannels,
      connected_channels: connectedChannels,
      approved_drafts: approvedDrafts,
      pending_review_drafts: pendingReviewDrafts,
      pending_jobs: pendingJobs,
      failed_jobs: failedJobs,
      published_today: publishedToday,
      timezone: activeTz,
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
        publishing_mode: String(r.publishing_mode || 'review'),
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
    const tenantId = req.tenantContext?.tenantId || ensureDefaultTenantForUser(db, uid);
    const preferredTimes = Array.isArray(req.body?.preferred_times) ? req.body.preferred_times.slice(0, 10) : ['12:30'];
    const contentKind = String(req.body?.content_kind || req.body?.style || 'Educational Explainer').slice(0, 80);
    const contentBrief = String(req.body?.content_brief || '').slice(0, 300);
    const preferredFeedUrl = String(req.body?.preferred_feed_url || '').slice(0, 300);
    const automationMode = req.body?.automation_mode === 'auto' ? 'auto' : 'manual';
    const agentEnabled = req.body?.agent_enabled === true ? 1 : 0;
    const agentAutoApprove = req.body?.agent_auto_approve === true ? 1 : 0;
    const contentFormat = ['short', 'long_video', 'storyteller'].includes(String(req.body?.content_format))
      ? String(req.body.content_format)
      : 'short';
    const defaultPrivacyStatus = ['public', 'unlisted', 'private'].includes(String(req.body?.default_privacy_status))
      ? String(req.body.default_privacy_status)
      : 'private';
    const executionPreference = ['auto', 'cloud', 'local_worker'].includes(String(req.body?.execution_preference))
      ? String(req.body.execution_preference)
      : 'cloud';
    const maxDur = contentFormat === 'long_video' ? 7200 : 300;
    let trainingProfileId: number | null = null;
    if (req.body?.training_profile_id !== undefined && req.body?.training_profile_id !== null && req.body?.training_profile_id !== '') {
      const candidatePid = Number(req.body.training_profile_id);
      if (Number.isInteger(candidatePid) && candidatePid > 0) {
        const ownsProfile = db.prepare('SELECT id FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').get(candidatePid, uid);
        if (ownsProfile) trainingProfileId = candidatePid;
      }
    }
    const userSettingsForTz = getOrInitUserSettings(db, uid);
    const requestedTz = typeof req.body?.timezone === 'string' ? req.body.timezone.trim() : '';
    if (requestedTz && !isValidIanaTimeZone(requestedTz)) {
      return res.status(422).json({ detail: 'Invalid IANA timezone identifier.' });
    }
    const channelTimezone = requestedTz || normalizeTimezone(userSettingsForTz.timezone, config.timezone);
    const rawTimer = typeof req.body?.schedule_timer_time === 'string' ? req.body.schedule_timer_time.trim() : '';
    if (rawTimer && !/^([01]\d|2[0-3]):[0-5]\d$/.test(rawTimer)) {
      return res.status(422).json({ detail: 'schedule_timer_time must be in HH:MM 24-hour format.' });
    }
    const requestedFullAuto = req.body?.publishing_mode === 'full_auto';
    const fullAutoConfirmed = req.body?.confirm_full_auto === true;
    if (requestedFullAuto && !fullAutoConfirmed) {
      return res.status(400).json({
        detail: 'Enabling Full Auto publishing requires explicit confirmation (confirm_full_auto: true).',
      });
    }
    const publishingMode = requestedFullAuto && fullAutoConfirmed ? 'full_auto' : 'review';
    const approvalRequired = publishingMode === 'full_auto' ? 0 : 1;
    const effectiveAgentAutoApprove = publishingMode === 'full_auto' ? 1 : agentAutoApprove;
    const info = db
      .prepare(
        `INSERT INTO channels (
           tenant_id, owner_uid, name, platform, niche_id, language, audience, style, tone,
           content_kind, content_brief, preferred_feed_url,
           duration_seconds, subtitle_style, posts_per_day, preferred_times_json,
           publish_window_start, publish_window_end, timezone, schedule_timer_time, automation_mode,
           agent_enabled, agent_auto_approve, training_profile_id,
           content_format, default_privacy_status, execution_preference,
           publishing_mode, approval_required, active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        tenantId,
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
        Math.min(maxDur, Math.max(10, Number(req.body?.duration_seconds) || (contentFormat === 'long_video' ? 480 : 35))),
        String(req.body?.subtitle_style || 'Bold').slice(0, 40),
        Math.min(20, Math.max(1, Number(req.body?.posts_per_day) || 1)),
        JSON.stringify(preferredTimes),
        String(req.body?.publish_window_start || '08:00').slice(0, 5),
        String(req.body?.publish_window_end || '22:00').slice(0, 5),
        channelTimezone.slice(0, 80),
        rawTimer,
        automationMode,
        agentEnabled,
        effectiveAgentAutoApprove,
        trainingProfileId,
        contentFormat,
        defaultPrivacyStatus,
        executionPreference,
        publishingMode,
        approvalRequired,
        now,
        now,
      );

    const channelId = Number(info.lastInsertRowid);
    db.prepare(
      `INSERT INTO platform_accounts (tenant_id, owner_uid, channel_id, platform, connected, updated_at)
       VALUES (?, ?, ?, ?, 0, ?)`,
    ).run(tenantId, uid, channelId, platform, now);

    addOwnerLog(db, uid, 'channels', `Created ${platform} channel profile "${name}".`, channelId);
    if (agentEnabled === 1 || automationMode === 'auto') {
      options?.onAutomationWakeup?.();
    }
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
      ['subtitle_style', 40],
      ['publish_window_start', 5],
      ['publish_window_end', 5],
      ['automation_mode', 30],
      ['agent_goal', 400],
    ];
    for (const [field, maxLen] of stringFields) {
      if (typeof req.body?.[field] === 'string') {
        updates.push(`${field} = ?`);
        params.push(req.body[field].trim().slice(0, maxLen));
      }
    }
    if (typeof req.body?.timezone === 'string') {
      const cleanTz = req.body.timezone.trim();
      if (!isValidIanaTimeZone(cleanTz)) {
        return res.status(422).json({ detail: 'Invalid IANA timezone identifier.' });
      }
      updates.push('timezone = ?');
      params.push(cleanTz.slice(0, 80));
    }
    if (typeof req.body?.schedule_timer_time === 'string') {
      const cleanTimer = req.body.schedule_timer_time.trim();
      if (cleanTimer && !/^([01]\d|2[0-3]):[0-5]\d$/.test(cleanTimer)) {
        return res.status(422).json({ detail: 'schedule_timer_time must be in HH:MM 24-hour format.' });
      }
      updates.push('schedule_timer_time = ?');
      params.push(cleanTimer);
    }
    if (['short', 'long_video', 'storyteller'].includes(String(req.body?.content_format))) {
      updates.push('content_format = ?');
      params.push(String(req.body.content_format));
    }
    if (['public', 'unlisted', 'private'].includes(String(req.body?.default_privacy_status))) {
      updates.push('default_privacy_status = ?');
      params.push(String(req.body.default_privacy_status));
    }
    if (['auto', 'cloud', 'local_worker'].includes(String(req.body?.execution_preference))) {
      updates.push('execution_preference = ?');
      params.push(String(req.body.execution_preference));
    }
    if (typeof req.body?.content_kind === 'string' && typeof req.body?.style !== 'string') {
      updates.push('style = ?');
      params.push(req.body.content_kind.trim().slice(0, 80));
    } else if (typeof req.body?.style === 'string' && typeof req.body?.content_kind !== 'string') {
      updates.push('content_kind = ?');
      params.push(req.body.style.trim().slice(0, 80));
    }
    if (typeof req.body?.posts_per_day === 'number') {
      updates.push('posts_per_day = ?');
      params.push(Math.min(20, Math.max(1, Math.round(req.body.posts_per_day))));
    }
    if (typeof req.body?.duration_seconds === 'number') {
      updates.push('duration_seconds = ?');
      params.push(Math.min(7200, Math.max(10, Math.round(req.body.duration_seconds))));
    }
    if (typeof req.body?.active === 'boolean') {
      updates.push('active = ?');
      params.push(req.body.active ? 1 : 0);
    }
    if (typeof req.body?.agent_enabled === 'boolean') {
      updates.push('agent_enabled = ?');
      params.push(req.body.agent_enabled ? 1 : 0);
    }
    if (typeof req.body?.agent_auto_approve === 'boolean') {
      updates.push('agent_auto_approve = ?');
      params.push(req.body.agent_auto_approve ? 1 : 0);
    }
    if (req.body?.publishing_mode !== undefined) {
      const requestedMode = String(req.body.publishing_mode);
      if (requestedMode !== 'review' && requestedMode !== 'full_auto') {
        return res.status(422).json({ detail: 'publishing_mode must be review or full_auto.' });
      }
      if (requestedMode === 'full_auto') {
        if (req.body?.confirm_full_auto !== true) {
          return res.status(400).json({
            detail: 'Enabling Full Auto publishing requires explicit confirmation (confirm_full_auto: true).',
          });
        }
        updates.push('publishing_mode = ?', 'approval_required = ?', 'agent_auto_approve = ?');
        params.push('full_auto', 0, 1);
      } else {
        updates.push('publishing_mode = ?', 'approval_required = ?', 'agent_auto_approve = ?');
        params.push('review', 1, 0);
      }
    } else if (typeof req.body?.approval_required === 'boolean') {
      if (req.body.approval_required === false && req.body?.confirm_full_auto !== true) {
        return res.status(400).json({
          detail: 'Disabling required human approval requires explicit confirmation (confirm_full_auto: true).',
        });
      }
      updates.push('approval_required = ?');
      params.push(req.body.approval_required ? 1 : 0);
      if (req.body.approval_required) {
        updates.push('publishing_mode = ?', 'agent_auto_approve = ?');
        params.push('review', 0);
      }
    }
    if (req.body?.training_profile_id === null || req.body?.training_profile_id === '') {
      updates.push('training_profile_id = NULL');
    } else if (req.body?.training_profile_id !== undefined) {
      const pid = Number(req.body.training_profile_id);
      if (Number.isInteger(pid) && pid > 0) {
        const ownsProfile = db.prepare('SELECT id FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').get(pid, uid);
        if (!ownsProfile) return res.status(404).json({ detail: 'AI training profile not found' });
        updates.push('training_profile_id = ?');
        params.push(pid);
      }
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      params.push(nowIso(), channelId, uid);
      db.prepare(`UPDATE channels SET ${updates.join(', ')} WHERE id = ? AND owner_uid = ?`).run(...params);
    }
    if (req.body?.execution_preference === 'cloud') {
      const promoted = promoteStalledLocalWorkerJobsForCloudChannels(db, channelId);
      if (promoted > 0) {
        addOwnerLog(db, uid, 'scheduler', `Re-routed ${promoted} awaiting worker job(s) to Cloud Run execution.`, channelId);
      }
      void processNextPendingJob(db);
    }
    if (req.body?.agent_enabled === true || req.body?.automation_mode === 'auto' || req.body?.execution_preference === 'cloud') {
      options?.onAutomationWakeup?.();
    }
    const updatedRow = db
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
         WHERE c.id = ? AND c.owner_uid = ?`,
      )
      .get(channelId, uid) as Record<string, unknown>;
    res.json({
      ...updatedRow,
      connected: Boolean(updatedRow.connected),
      preferred_times: JSON.parse(String(updatedRow.preferred_times_json || '["12:30"]')),
    });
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

  // --- OAuth-only & Alternative Account Linking ---
  app.get('/api/oauth/:platform/start', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const platform = req.params.platform;
    if (platform !== 'youtube' && platform !== 'instagram') {
      return res.status(400).json({ detail: 'Platform must be youtube or instagram' });
    }
    const channelId = Number(req.query.channel_id);
    const originHeader = typeof req.query.origin === 'string' ? req.query.origin : `${req.protocol}://${req.get('host')}`;
    const authMethod = req.query.method === 'facebook' ? 'facebook' : 'instagram';
    try {
      const result = startChannelOAuth(db, uid, channelId, platform, originHeader, authMethod);
      res.json({ auth_url: result.authUrl, redirect_uri: result.redirectUri, auth_method: authMethod });
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({
        detail: err instanceof Error ? err.message : 'OAuth start failed',
        redirect_uri: getRedirectUri(platform, originHeader),
      });
    }
  });

  app.post('/api/oauth/instagram/facebook-sdk-complete', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.body?.channel_id);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      return res.status(400).json({ detail: 'Valid channel_id is required.' });
    }
    const appIdRaw = typeof req.body?.app_id === 'string' ? req.body.app_id.trim() : undefined;
    if (appIdRaw && !/^\d{6,30}$/.test(appIdRaw)) {
      return res.status(422).json({ detail: 'Facebook App ID must be numeric (6-30 digits).' });
    }
    try {
      const result = await completeFacebookSdkInstagramOAuth(
        db,
        {
          ownerUid: uid,
          channelId,
          code: typeof req.body?.code === 'string' ? req.body.code : undefined,
          accessToken: typeof req.body?.access_token === 'string' ? req.body.access_token : undefined,
          appId: appIdRaw,
        },
        fetchFn,
      );
      res.json({
        connected: true,
        channel_id: result.channelId,
        account_label: result.accountLabel,
        platform: result.platform,
      });
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Facebook SDK login failed' });
    }
  });

  app.post('/api/oauth/:channel_id/instagram-webhook', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    try {
      const result = await connectInstagramViaWebhook(
        db,
        uid,
        channelId,
        String(req.body?.webhook_url || ''),
        typeof req.body?.label === 'string' ? req.body.label : undefined,
      );
      res.json(result);
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Webhook connection failed' });
    }
  });

  app.post('/api/oauth/:channel_id/instagram-webhook/test', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    try {
      const result = await testInstagramWebhookConnection(db, uid, channelId, fetchFn);
      res.json(result);
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Webhook test failed' });
    }
  });

  app.post('/api/oauth/:channel_id/instagram-server-token', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    try {
      const result = await connectInstagramWithServerToken(db, uid, channelId, fetchFn);
      res.json(result);
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      res.status(status).json({ detail: err instanceof Error ? err.message : 'Server token connection failed' });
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
        contentFormat:
          typeof req.body?.content_format === 'string'
            ? (req.body.content_format as 'short' | 'shorts' | 'long_video' | 'long_form' | 'storyteller')
            : undefined,
        timezone: typeof req.body?.timezone === 'string' ? req.body.timezone : undefined,
        audience: typeof req.body?.audience === 'string' ? req.body.audience : undefined,
        cta: typeof req.body?.cta === 'string' ? req.body.cta : undefined,
        angle: typeof req.body?.angle === 'string' ? req.body.angle : undefined,
        language: typeof req.body?.language === 'string' ? req.body.language : undefined,
        tone: typeof req.body?.tone === 'string' ? req.body.tone : undefined,
        durationSeconds: req.body?.duration_seconds ? Number(req.body.duration_seconds) : undefined,
        subtitleStyle: typeof req.body?.subtitle_style === 'string' ? req.body.subtitle_style : undefined,
        autoRender: req.body?.auto_render !== false,
        includeNarration: Boolean(req.body?.include_narration),
        autoPublish: typeof req.body?.auto_publish === 'boolean' ? req.body.auto_publish : undefined,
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
    const explicitProfileId = req.body?.training_profile_id ? Number(req.body.training_profile_id) : null;
    const trainingProfile = resolveEffectiveTrainingProfile(db, uid, {
      explicitProfileId,
      channelId: channel.id,
    });
    const trainedContext = buildTrainedPromptBlock(trainingProfile);
    const presenterMode = ['auto', 'character_only', 'photo_first'].includes(String(req.body?.presenter_mode))
      ? String(req.body.presenter_mode)
      : trainingProfile?.character_design?.presenterMode || userSettings.presenter_mode || 'auto';

    const providerName = String(req.body?.provider || userSettings.llm_provider || 'gemini').toLowerCase() as
      | 'gemini'
      | 'ollama';
    const modelOverride =
      typeof req.body?.model === 'string' && req.body.model.trim()
        ? req.body.model.trim()
        : providerName === 'ollama' && trainingProfile?.ollama_custom_model
          ? trainingProfile.ollama_custom_model
          : undefined;
    const language = String(req.body?.language || channel.language).slice(0, 40);
    const tone = String(req.body?.tone || channel.tone).slice(0, 80);
    const channelExt = channel as typeof channel & { content_format?: string };
    const formatSpec = resolveContentFormatSpec({
      contentFormat: typeof req.body?.content_format === 'string' ? req.body.content_format : undefined,
      channelFormat: channelExt.content_format,
      durationSeconds: req.body?.duration_seconds ? Number(req.body.duration_seconds) : undefined,
      channelDurationSeconds: channel.duration_seconds,
    });
    const durationSeconds = formatSpec.durationSeconds;
    const storedContentFormat =
      formatSpec.contentFormat === 'long_form'
        ? 'long_video'
        : formatSpec.contentFormat === 'storyteller'
          ? 'storyteller'
          : 'short';
    const audience = String(req.body?.audience || channel.audience || '').trim().slice(0, 200);
    const cta = typeof req.body?.cta === 'string' ? req.body.cta.trim().slice(0, 200) : '';
    const angle = typeof req.body?.angle === 'string' ? req.body.angle.trim().slice(0, 300) : '';
    const contentKind = typeof req.body?.content_kind === 'string' && req.body.content_kind.trim()
      ? req.body.content_kind.trim().slice(0, 80)
      : channel.style;

    try {
      const effectiveGeminiModel = (userSettings.gemini_model || config.geminiModel || config.geminiAgentModel || 'gemini-4-hydrogen').trim();
      const draftInput = {
        platform: channel.platform,
        formatMode: formatSpec.contentFormat,
        niche: niche?.name || 'General',
        topic,
        language,
        audience,
        durationSeconds,
        tone,
        style: contentKind,
        cta: cta || undefined,
        angle: angle || undefined,
        trainedSystemContext: trainedContext || undefined,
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
      };
      const ollamaModelResolved =
        providerName === 'ollama' && trainingProfile?.ollama_custom_model
          ? trainingProfile.ollama_custom_model
          : userSettings.ollama_model;

      const generated =
        formatSpec.contentFormat === 'long_form'
          ? await generateLongFormVideoDraft({
              input: draftInput,
              primaryProvider: providerName,
              geminiModel: effectiveGeminiModel,
              ollamaUrl: userSettings.ollama_url,
              ollamaModel: ollamaModelResolved,
              freeTierOnly: Boolean(userSettings.free_tier_only),
            })
          : await generateDraftWithProviderFallback({
              input: draftInput,
              primaryProvider: providerName,
              geminiModel: effectiveGeminiModel,
              ollamaUrl: userSettings.ollama_url,
              ollamaModel: ollamaModelResolved,
              modelOverride,
              freeTierOnly: Boolean(userSettings.free_tier_only),
            });

      const chapters = 'chapters' in generated && Array.isArray(generated.chapters) ? generated.chapters : [];
      const now = nowIso();
      const briefJson = JSON.stringify({
        content_kind: contentKind,
        content_format: storedContentFormat,
        aspect_ratio: formatSpec.aspectRatio,
        audience,
        cta,
        angle,
      });
      const info = db
        .prepare(
          `INSERT INTO content_projects (
             owner_uid, channel_id, trend_id, title, hook, topic, language, duration_seconds,
             content_format, aspect_ratio, tone, script, description, hashtags_json, scenes_json,
             chapters_json, claims_to_check_json, source_urls_json, sourced_facts_json,
             creative_suggestions_json, provider_name, model_id, training_profile_id, presenter_mode,
             production_brief_json, approval_status, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', 'draft', ?, ?)`,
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
          storedContentFormat,
          formatSpec.aspectRatio,
          tone,
          generated.script,
          generated.description,
          JSON.stringify(generated.hashtags),
          JSON.stringify(generated.suggested_scenes),
          JSON.stringify(chapters),
          JSON.stringify(generated.claims_to_check),
          JSON.stringify(generated.cited_source_urls),
          JSON.stringify(generated.sourced_facts),
          JSON.stringify(generated.creative_suggestions),
          generated.provider,
          generated.model,
          trainingProfile?.id ?? null,
          presenterMode,
          briefJson,
          now,
          now,
        );

      const projectId = Number(info.lastInsertRowid);
      const fallbackFrom = 'fallback_from' in generated ? generated.fallback_from : undefined;
      addOwnerLog(
        db,
        uid,
        'pipeline',
        `Generated ${storedContentFormat} draft #${projectId} (${formatSpec.aspectRatio}, ${durationSeconds}s) via ${generated.provider}:${generated.model}${fallbackFrom ? ` (fallback from ${fallbackFrom})` : ''}.`,
        channel.id,
      );
      res.status(201).json({
        id: projectId,
        ...generated,
        content_format: storedContentFormat,
        aspect_ratio: formatSpec.aspectRatio,
        duration_seconds: durationSeconds,
        chapters,
        training_profile_id: trainingProfile?.id ?? null,
        presenter_mode: presenterMode,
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

  app.post('/api/content/:content_id/regenerate', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    const existing = db
      .prepare('SELECT * FROM content_projects WHERE id = ? AND owner_uid = ?')
      .get(contentId, uid) as
      | {
          id: number;
          channel_id: number;
          trend_id: number | null;
          topic: string;
          language: string;
          duration_seconds: number;
          tone: string;
          provider_name: string;
          model_id: string;
          rendered_path: string | null;
          subtitle_path: string | null;
          production_brief_json?: string;
        }
      | undefined;
    if (!existing) return res.status(404).json({ detail: 'Content project not found' });

    const channel = db
      .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
      .get(existing.channel_id, uid) as
      | {
          id: number;
          platform: 'youtube' | 'instagram';
          niche_id: number;
          language: string;
          audience: string;
          style: string;
          content_kind?: string;
          tone: string;
          duration_seconds: number;
        }
      | undefined;
    if (!channel) return res.status(404).json({ detail: 'Channel not found' });

    const niche = db.prepare('SELECT name FROM niches WHERE id = ?').get(channel.niche_id) as { name: string } | undefined;
    const trend = existing.trend_id
      ? (db
          .prepare('SELECT * FROM trends WHERE id = ? AND owner_uid = ?')
          .get(existing.trend_id, uid) as
          | {
              source_title: string;
              source_url: string;
              publisher: string;
              published_at: string | null;
              summary: string;
              verified: number;
            }
          | undefined)
      : undefined;

    let brief: { content_kind?: string; audience?: string; cta?: string; angle?: string } = {};
    try {
      brief = JSON.parse(existing.production_brief_json || '{}') as typeof brief;
    } catch {
      brief = {};
    }

    const userSettings = getOrInitUserSettings(db, uid);
    const trainingProfile = resolveEffectiveTrainingProfile(db, uid, {
      explicitProfileId: req.body?.training_profile_id ? Number(req.body.training_profile_id) : null,
      contentId: existing.id,
      channelId: channel.id,
    });
    const trainedContext = buildTrainedPromptBlock(trainingProfile);
    const freeTierOnly = Boolean(userSettings.free_tier_only);
    const topic = typeof req.body?.topic === 'string' && req.body.topic.trim().length >= 3
      ? req.body.topic.trim().slice(0, 300)
      : existing.topic;
    const angle = typeof req.body?.angle === 'string' ? req.body.angle.trim().slice(0, 300) : brief.angle;
    const requestedProvider = (req.body?.provider === 'gemini' || req.body?.provider === 'ollama'
      ? req.body.provider
      : userSettings.llm_provider || existing.provider_name || 'gemini') as 'gemini' | 'ollama';

    let modelOverride = typeof req.body?.model === 'string' && req.body.model.trim()
      ? req.body.model.trim()
      : undefined;
    const effectiveGeminiModel = (userSettings.gemini_model || config.geminiModel || config.geminiAgentModel || 'gemini-4-hydrogen').trim();

    if (!modelOverride && req.body?.prefer_alternate_model !== false && requestedProvider === 'gemini') {
      const chain = buildGeminiFallbackChain(effectiveGeminiModel, freeTierOnly);
      const alternate = chain.find((m) => m !== existing.model_id);
      if (alternate) modelOverride = alternate;
    }

    try {
      const generated = await generateDraftWithProviderFallback({
        input: {
          platform: channel.platform,
          niche: niche?.name || 'General',
          topic,
          language: existing.language || channel.language,
          audience: brief.audience || channel.audience || '',
          durationSeconds: existing.duration_seconds || channel.duration_seconds || 35,
          tone: existing.tone || channel.tone || 'Clear and informative',
          style: brief.content_kind || channel.content_kind || channel.style || 'Educational Explainer',
          cta: brief.cta,
          angle: angle || undefined,
          trainedSystemContext: trainedContext || undefined,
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
        primaryProvider: requestedProvider,
        geminiModel: effectiveGeminiModel,
        ollamaUrl: userSettings.ollama_url,
        ollamaModel:
          requestedProvider === 'ollama' && trainingProfile?.ollama_custom_model
            ? trainingProfile.ollama_custom_model
            : userSettings.ollama_model,
        modelOverride,
        freeTierOnly,
      });

      if (existing.rendered_path) {
        try {
          fs.rmSync(resolveSafePath(EXPORTS_DIR, existing.rendered_path), { force: true });
        } catch {
          // ignore
        }
      }
      if (existing.subtitle_path) {
        try {
          fs.rmSync(resolveSafePath(EXPORTS_DIR, existing.subtitle_path), { force: true });
        } catch {
          // ignore
        }
      }

      const now = nowIso();
      const nextBriefJson = JSON.stringify({ ...brief, angle: angle || '' });
      db.prepare(
        `UPDATE content_projects
         SET topic = ?, title = ?, hook = ?, script = ?, description = ?,
             hashtags_json = ?, scenes_json = ?, claims_to_check_json = ?, source_urls_json = ?,
             sourced_facts_json = ?, creative_suggestions_json = ?,
             provider_name = ?, model_id = ?, production_brief_json = ?,
             training_profile_id = COALESCE(?, training_profile_id),
             rendered_path = NULL, subtitle_path = NULL, staged_video_url = NULL, staged_storage_path = NULL,
             approval_status = 'pending_review', approved_at = NULL, status = 'draft', updated_at = ?
         WHERE id = ? AND owner_uid = ?`,
      ).run(
        topic,
        generated.title,
        generated.hook,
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
        nextBriefJson,
        trainingProfile?.id ?? null,
        now,
        contentId,
        uid,
      );

      addOwnerLog(
        db,
        uid,
        'pipeline',
        `Regenerated draft #${contentId} via ${generated.provider}:${generated.model}${generated.fallback_from ? ` (fallback from ${generated.fallback_from})` : ''}.`,
        channel.id,
      );

      res.json({
        id: contentId,
        ...generated,
        approval_status: 'pending_review',
        status: 'draft',
      });
    } catch (err) {
      if (err instanceof ProviderError) {
        addOwnerLog(db, uid, 'pipeline', `Draft regeneration failed (${err.code}): ${err.message}`, channel.id, 'ERROR');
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
        quality_checked: Boolean(r.quality_checked),
        quality_issues: (() => {
          try {
            return JSON.parse(String(r.quality_issues_json || '[]'));
          } catch {
            return [];
          }
        })(),
        chapters: (() => {
          try {
            return JSON.parse(String(r.chapters_json || '[]'));
          } catch {
            return [];
          }
        })(),
        thumbnail_url: r.thumbnail_path ? `/api/exports/${r.channel_id}/${r.id}/thumbnail` : null,
        rendered_url: r.rendered_path ? `/api/exports/${r.channel_id}/${r.id}` : null,
        subtitle_url:
          r.subtitle_path || r.rendered_path || r.script
            ? `/api/exports/${r.channel_id}/${r.id}/subtitles`
            : null,
        gemini_file_name: r.gemini_file_name || null,
        gemini_file_expires_at: r.gemini_file_expires_at || null,
        gemini_staging_expired: r.gemini_file_uri
          ? !isGeminiStagedFileValid({
              gemini_file_uri: String(r.gemini_file_uri || ''),
              gemini_file_expires_at: r.gemini_file_expires_at ? String(r.gemini_file_expires_at) : null,
            })
          : false,
        approved_by: r.approved_by || null,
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
      params.push(req.body.title.trim().slice(0, 300));
      coreContentChanged = true;
    }
    if (typeof req.body?.hook === 'string') {
      updates.push('hook = ?');
      params.push(req.body.hook.trim().slice(0, 1000));
      coreContentChanged = true;
    }
    if (typeof req.body?.script === 'string') {
      updates.push('script = ?');
      params.push(req.body.script.slice(0, 200000));
      coreContentChanged = true;
    }
    if (typeof req.body?.description === 'string') {
      updates.push('description = ?');
      params.push(req.body.description.slice(0, 20000));
      coreContentChanged = true;
    }
    if (Array.isArray(req.body?.hashtags)) {
      updates.push('hashtags_json = ?');
      params.push(JSON.stringify(req.body.hashtags.slice(0, 20)));
      coreContentChanged = true;
    }
    if (Array.isArray(req.body?.suggested_scenes)) {
      const sanitizedScenes = req.body.suggested_scenes.slice(0, 32).map((sc: Record<string, unknown>) => {
        const rawEmo = String(sc?.emotion || '').trim().toLowerCase() as SceneEmotion;
        const rawAct = String(sc?.action || '').trim().toLowerCase() as CharacterAction;
        return {
          timestamp_range: String(sc?.timestamp_range || '0-5s').slice(0, 40),
          visual_cue: String(sc?.visual_cue || '').slice(0, 400),
          narration_line: String(sc?.narration_line || '').slice(0, 1200),
          ...(typeof sc?.image_search_query === 'string' && sc.image_search_query.trim()
            ? { image_search_query: sc.image_search_query.trim().slice(0, 140) }
            : {}),
          ...(typeof sc?.visual_motif === 'string' && sc.visual_motif.trim()
            ? { visual_motif: sc.visual_motif.trim().slice(0, 40) }
            : {}),
          ...(sc?.visual_mode === 'photo' || sc?.visual_mode === 'character'
            ? { visual_mode: sc.visual_mode }
            : {}),
          ...(VALID_SCENE_EMOTIONS.includes(rawEmo) ? { emotion: rawEmo } : {}),
          ...(VALID_CHARACTER_ACTIONS.includes(rawAct) ? { action: rawAct } : {}),
          ...(typeof sc?.voice_style === 'string' && sc.voice_style.trim()
            ? { voice_style: sc.voice_style.trim().slice(0, 120) }
            : {}),
          ...(typeof sc?.key_term === 'string' && sc.key_term.trim()
            ? { key_term: sc.key_term.trim().slice(0, 80) }
            : {}),
          ...(typeof sc?.term_explanation === 'string' && sc.term_explanation.trim()
            ? { term_explanation: sc.term_explanation.trim().slice(0, 260) }
            : {}),
          ...(typeof sc?.relevant_example === 'string' && sc.relevant_example.trim()
            ? { relevant_example: sc.relevant_example.trim().slice(0, 260) }
            : {}),
        };
      });
      updates.push('scenes_json = ?');
      params.push(JSON.stringify(sanitizedScenes));
      coreContentChanged = true;
    }
    if (typeof req.body?.content_format === 'string' && ['short', 'long_video', 'storyteller'].includes(req.body.content_format)) {
      updates.push('content_format = ?');
      params.push(req.body.content_format);
      if (req.body.content_format === 'long_video' && typeof req.body?.aspect_ratio !== 'string') {
        updates.push("aspect_ratio = '16:9'");
      } else if (req.body.content_format === 'short' && typeof req.body?.aspect_ratio !== 'string') {
        updates.push("aspect_ratio = '9:16'");
      }
    }
    if (typeof req.body?.aspect_ratio === 'string' && ['9:16', '16:9'].includes(req.body.aspect_ratio)) {
      updates.push('aspect_ratio = ?');
      params.push(req.body.aspect_ratio);
    }
    if (typeof req.body?.duration_seconds === 'number') {
      updates.push('duration_seconds = ?');
      params.push(Math.min(7200, Math.max(10, Math.round(req.body.duration_seconds))));
    }
    if (typeof req.body?.caption_text === 'string') {
      updates.push('caption_text = ?');
      params.push(req.body.caption_text.slice(0, 20000));
    }
    if (typeof req.body?.subtitle_style === 'string' && ['Bold', 'Minimal', 'High Contrast', 'None'].includes(req.body.subtitle_style)) {
      updates.push('subtitle_style = ?');
      params.push(req.body.subtitle_style);
    }
    if (typeof req.body?.srt_content === 'string') {
      const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, '_');
      const targetDir = path.join(EXPORTS_DIR, safeUid, `channel-${existing.channel_id}`);
      fs.mkdirSync(targetDir, { recursive: true });
      const canonicalSrt = path.join(targetDir, `content-${contentId}.srt`);
      let targetSrt = resolveSafePath(EXPORTS_DIR, canonicalSrt);
      if (existing.subtitle_path) {
        try {
          targetSrt = resolveConfinedStudioFile(EXPORTS_DIR, existing.subtitle_path, { expectedOwnerUid: uid });
        } catch {
          targetSrt = resolveSafePath(EXPORTS_DIR, canonicalSrt);
        }
      }
      fs.writeFileSync(targetSrt, req.body.srt_content.slice(0, 200000), 'utf8');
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

  app.get('/api/content/:content_id/scenes/:scene_index/preview', requireAuth, (req: AuthedRequest, res) => {
    try {
      const uid = req.authUser!.uid;
      const contentId = Number(req.params.content_id);
      const sceneIdx = Number(req.params.scene_index);
      if (!Number.isInteger(contentId) || contentId <= 0) {
        return res.status(400).json({ detail: 'Invalid content ID' });
      }
      if (!Number.isInteger(sceneIdx) || sceneIdx < 0) {
        return res.status(400).json({ detail: 'Invalid scene index' });
      }
      const project = db
        .prepare('SELECT id, channel_id, topic, title, aspect_ratio, content_format, scenes_json, production_brief_json FROM content_projects WHERE id = ? AND owner_uid = ?')
        .get(contentId, uid) as
        | {
            id: number;
            channel_id: number;
            topic: string;
            title: string;
            aspect_ratio: string;
            content_format: string;
            scenes_json: string;
            production_brief_json: string;
          }
        | undefined;
      if (!project) return res.status(404).json({ detail: 'Content project not found' });

      let scenes: Array<Record<string, unknown>> = [];
      try {
        const parsed = JSON.parse(project.scenes_json || '[]');
        scenes = Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
      } catch {
        scenes = [];
      }
      if (scenes.length > 0 && sceneIdx >= scenes.length) {
        return res.status(404).json({ detail: 'Scene index out of bounds' });
      }
      const rawScene = scenes[sceneIdx];
      const sc: Record<string, unknown> = rawScene && typeof rawScene === 'object' ? rawScene : {};
      let campaignStyle = 'Educational Explainer';
      try {
        const brief = JSON.parse(project.production_brief_json || '{}') as { content_kind?: string };
        if (brief && typeof brief.content_kind === 'string' && brief.content_kind) {
          campaignStyle = brief.content_kind;
        }
      } catch {
        // ignore
      }
      const trainingProfile = resolveEffectiveTrainingProfile(db, uid, {
        contentId: project.id,
        channelId: project.channel_id,
      });
      const qEmotion = typeof req.query.emotion === 'string' ? req.query.emotion.trim().toLowerCase() : '';
      const qAction = typeof req.query.action === 'string' ? req.query.action.trim().toLowerCase() : '';
      const rawEmotion = (qEmotion || String(sc.emotion || 'confident')).toLowerCase() as SceneEmotion;
      const rawAction = (qAction || String(sc.action || 'explaining')).toLowerCase() as CharacterAction;
      const aspectRatio =
        project.aspect_ratio === '16:9' || project.content_format === 'long_video' ? '16:9' : '9:16';

      const png = generateScenePreviewPngBuffer({
        segment: {
          index: sceneIdx,
          start: 0,
          end: 5,
          main: String(sc.narration_line || project.title || project.topic || 'Scene Preview'),
          cue: String(sc.visual_cue || project.topic || 'Explainer scene'),
          keyTerm: typeof sc.key_term === 'string' ? sc.key_term : undefined,
          termExplanation: typeof sc.term_explanation === 'string' ? sc.term_explanation : undefined,
          relevantExample: typeof sc.relevant_example === 'string' ? sc.relevant_example : undefined,
          visualMotif: typeof sc.visual_motif === 'string' ? sc.visual_motif : undefined,
          visualMode: sc.visual_mode === 'photo' || sc.visual_mode === 'character' ? sc.visual_mode : undefined,
          emotion: VALID_SCENE_EMOTIONS.includes(rawEmotion) ? rawEmotion : 'confident',
          action: VALID_CHARACTER_ACTIONS.includes(rawAction) ? rawAction : 'explaining',
          voiceStyle: typeof sc.voice_style === 'string' ? sc.voice_style : undefined,
        },
        totalSegments: Math.max(1, scenes.length),
        topic: String(project.topic || project.title || 'Key Insight'),
        campaignStyle,
        design: trainingProfile?.character_design,
        aspectRatio,
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(png);
    } catch (err) {
      return res.status(500).json({ detail: redactSecrets(err) || 'Failed to render scene preview' });
    }
  });

  app.post('/api/content/:content_id/approve', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    const status = String(req.body?.approval_status || 'approved');
    if (!['approved', 'rejected', 'pending_review'].includes(status)) {
      return res.status(422).json({ detail: 'approval_status must be approved, rejected, or pending_review' });
    }
    const now = nowIso();
    const approvedBy = status === 'approved' ? `human:${uid}` : null;
    const project = db
      .prepare(
        `SELECT cp.id, cp.owner_uid, cp.channel_id, cp.tenant_id, cp.title, cp.caption_text, cp.script, cp.rendered_path, c.platform
         FROM content_projects cp
         JOIN channels c ON c.id = cp.channel_id
         WHERE cp.id = ? AND cp.owner_uid = ?`,
      )
      .get(contentId, uid) as
      | {
          id: number;
          owner_uid: string;
          channel_id: number;
          tenant_id: string;
          title: string;
          caption_text: string;
          script: string;
          rendered_path: string | null;
          platform: PublishPlatform;
        }
      | undefined;
    if (!project) return res.status(404).json({ detail: 'Content project not found' });

    db.prepare('UPDATE content_projects SET approval_status = ?, approved_at = ?, approved_by = ?, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
      status,
      status === 'approved' ? now : null,
      approvedBy,
      now,
      contentId,
      uid,
    );

    if (project.platform === 'youtube' || project.platform === 'instagram') {
      const contentSha256 = computePublishContentHash({
        contentId: project.id,
        channelId: project.channel_id,
        platform: project.platform,
        title: project.title,
        caption: project.caption_text || '',
        script: project.script || '',
        renderedPath: project.rendered_path || '',
      });
      recordHumanPublishApproval(db, {
        tenantId: project.tenant_id,
        ownerUid: project.owner_uid,
        channelId: project.channel_id,
        contentId: project.id,
        platform: project.platform,
        contentSha256,
        approverUid: uid,
        approverRole: req.authUser!.role,
        actorType: 'human',
        decision: status === 'approved' ? 'approved' : status === 'rejected' ? 'rejected' : 'revoked',
        note: 'Recorded via content review endpoint',
        ttlSeconds: 86400,
      });
    }

    addOwnerLog(db, uid, 'review', `Content #${contentId} marked ${status} by ${uid}.`);
    res.json({ id: contentId, approval_status: status, approved_by: approvedBy });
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
          production_brief_json?: string;
          include_narration?: number;
          subtitle_style?: string;
          training_profile_id?: number | null;
          presenter_mode?: string;
        }
      | undefined;
    if (!project) return res.status(404).json({ detail: 'Content project not found' });

    const channelRow = db
      .prepare('SELECT content_kind, style FROM channels WHERE id = ? AND owner_uid = ?')
      .get(project.channel_id, uid) as { content_kind?: string; style?: string } | undefined;
    let campaignStyle = channelRow?.content_kind || channelRow?.style || 'Educational Explainer';
    try {
      const briefParsed = JSON.parse(project.production_brief_json || '{}') as { content_kind?: string };
      if (briefParsed.content_kind) campaignStyle = briefParsed.content_kind;
    } catch {
      // keep channel default
    }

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
    const trainingProfile = resolveEffectiveTrainingProfile(db, uid, {
      explicitProfileId: req.body?.training_profile_id ? Number(req.body.training_profile_id) : null,
      contentId: project.id,
      channelId: project.channel_id,
    });
    const subtitleStyle = ['Bold', 'Minimal', 'High Contrast', 'None'].includes(String(req.body?.subtitle_style))
      ? String(req.body.subtitle_style)
      : project.subtitle_style || 'Bold';
    const presenterMode = (
      ['auto', 'character_only', 'photo_first'].includes(String(req.body?.presenter_mode))
        ? String(req.body.presenter_mode)
        : ['auto', 'character_only', 'photo_first'].includes(String(project.presenter_mode || ''))
          ? String(project.presenter_mode)
          : userSettings.presenter_mode || 'auto'
    ) as 'auto' | 'character_only' | 'photo_first';
    const ttsEffect =
      typeof req.body?.tts_effect === 'string' &&
      VALID_TTS_EFFECTS.includes(req.body.tts_effect as (typeof VALID_TTS_EFFECTS)[number])
        ? req.body.tts_effect
        : userSettings.tts_effect || 'studio';
    const includeNarration =
      req.body?.include_narration !== undefined
        ? Boolean(req.body.include_narration)
        : Boolean(project.include_narration || userSettings.tts_provider !== 'none' || config.geminiApiKey);
    const now = nowIso();

    const reprocessTag =
      req.body?.force_reprocess === true || req.body?.reprocess === true
        ? String(Date.now())
        : null;
    const renderIdempotencyKey = createDeterministicIdempotencyKey(
      {
        ownerUid: uid,
        channelId: project.channel_id,
        contentId: project.id,
        platform: 'render',
        jobType: 'render',
        scheduledSlot: 'manual',
      },
      reprocessTag,
    );

    // Non-blocking background queue mode for smooth UI transitions
    if (req.body?.async === true) {
      const queuedIns = db
        .prepare(
          `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, attempts, idempotency_key, created_at, updated_at)
           VALUES (?, ?, ?, 'render', 'pending', 'queued_render', 0, 0, ?, ?, ?)`,
        )
        .run(uid, project.channel_id, project.id, renderIdempotencyKey, now, now);
      let jobId = Number(queuedIns.lastInsertRowid);
      if (queuedIns.changes === 0) {
        const existingJob = db
          .prepare('SELECT id, status FROM publishing_jobs WHERE idempotency_key = ?')
          .get(renderIdempotencyKey) as { id: number; status: string } | undefined;
        if (existingJob) {
          jobId = existingJob.id;
          if (!['running', 'pending', 'rendering', 'generating', 'uploading'].includes(existingJob.status)) {
            db.prepare(
              "UPDATE publishing_jobs SET status = 'pending', stage = 'queued_render', attempts = 0, error = NULL, last_error_code = NULL, is_permanent_error = 0, next_retry_at = NULL, updated_at = ? WHERE id = ?",
            ).run(now, jobId);
          }
        }
      }
      db.prepare(
        "UPDATE content_projects SET include_narration = ?, subtitle_style = ?, presenter_mode = ?, training_profile_id = COALESCE(?, training_profile_id), status = 'rendering', updated_at = ? WHERE id = ?",
      ).run(includeNarration ? 1 : 0, subtitleStyle, presenterMode, trainingProfile?.id ?? null, now, project.id);
      void processNextPendingJob(db);
      return res.status(202).json({
        queued: true,
        job_id: jobId,
        content_id: project.id,
        batch_id: project.batch_id || `single-${project.id}`,
        status: 'rendering',
        subtitle_style: subtitleStyle,
        presenter_mode: presenterMode,
        include_narration: includeNarration,
      });
    }

    const syncRenderKey = createDeterministicIdempotencyKey(
      {
        ownerUid: uid,
        channelId: project.channel_id,
        contentId: project.id,
        platform: 'render',
        jobType: 'render',
        scheduledSlot: 'manual',
      },
      reprocessTag || String(Date.now()),
    );
    const jobRes = db
      .prepare(
        `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, attempts, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, 'render', 'running', 'ffmpeg_render', 10, 1, ?, ?, ?)`,
      )
      .run(uid, project.channel_id, project.id, syncRenderKey, now, now);
    const jobId = Number(jobRes.lastInsertRowid);

    db.prepare(
      "UPDATE content_projects SET include_narration = ?, subtitle_style = ?, presenter_mode = ?, training_profile_id = COALESCE(?, training_profile_id), status = 'rendering', updated_at = ? WHERE id = ?",
    ).run(includeNarration ? 1 : 0, subtitleStyle, presenterMode, trainingProfile?.id ?? null, now, project.id);

    const suggestedScenes = JSON.parse(project.scenes_json || '[]') as Array<{
      timestamp_range?: string;
      visual_cue?: string;
      narration_line?: string;
      image_search_query?: string;
      visual_motif?: string;
      visual_mode?: 'photo' | 'character';
      key_term?: string;
      term_explanation?: string;
      relevant_example?: string;
    }>;

    const projectExt = project as unknown as {
      content_format?: string;
      aspect_ratio?: string;
    };
    const renderFormatMode =
      projectExt.content_format === 'long_video' || projectExt.content_format === 'storyteller'
        ? projectExt.content_format
        : 'short';
    const renderAspectRatio =
      projectExt.aspect_ratio === '16:9' || projectExt.aspect_ratio === '9:16'
        ? projectExt.aspect_ratio
        : renderFormatMode === 'long_video'
          ? '16:9'
          : '9:16';

    try {
      const renderRes = await runPersistentRenderJob(db, {
        jobId,
        ownerUid: uid,
        channelId: project.channel_id,
        contentId: project.id,
        assetPath: asset?.path || null,
        durationSeconds: project.duration_seconds || 35,
        formatMode:
          renderFormatMode === 'long_video'
            ? 'long_form'
            : renderFormatMode === 'storyteller'
              ? 'storyteller'
              : 'shorts',
        aspectRatio: renderAspectRatio,
        includeNarration,
        ttsProvider: userSettings.tts_provider,
        ttsVoice: userSettings.tts_voice,
        ttsEffect,
        presenterMode,
        characterDesign: trainingProfile?.character_design,
        tone: project.tone,
        campaignStyle,
        subtitleStyle,
        title: project.title,
        hook: project.hook,
        topic: project.topic,
        scriptText: project.script,
        suggestedScenes,
        reuseExistingNarration: req.body?.reuse_narration !== false,
        allowOfflineTtsFallback: req.body?.allow_offline_tts !== false,
        onPartUpdate: (upd) => {
          const cur = db
            .prepare('SELECT build_parts_json FROM content_projects WHERE id = ? AND owner_uid = ?')
            .get(project.id, uid) as { build_parts_json?: string } | undefined;
          const merged = JSON.stringify(mergeBuildParts(cur?.build_parts_json, upd.buildParts || {}));
          const sets = ['build_parts_json = ?', 'updated_at = ?'];
          const vals: unknown[] = [merged, nowIso()];
          if (upd.narrationPath !== undefined) { sets.push('narration_path = ?'); vals.push(upd.narrationPath); }
          if (upd.narrationStatus !== undefined) { sets.push('narration_status = ?'); vals.push(upd.narrationStatus); }
          if (upd.narrationError !== undefined) { sets.push('narration_error = ?'); vals.push(upd.narrationError); }
          if (upd.narrationProvider !== undefined) { sets.push('narration_provider = ?'); vals.push(upd.narrationProvider); }
          if (upd.subtitlePath) { sets.push('subtitle_path = ?'); vals.push(upd.subtitlePath); }
          if (upd.thumbnailPath) { sets.push('thumbnail_path = ?'); vals.push(upd.thumbnailPath); }
          vals.push(project.id, uid);
          db.prepare(`UPDATE content_projects SET ${sets.join(', ')} WHERE id = ? AND owner_uid = ?`).run(...vals);
        },
      });
      const doneAt = nowIso();
      const curRow = db
        .prepare('SELECT build_parts_json FROM content_projects WHERE id = ? AND owner_uid = ?')
        .get(project.id, uid) as { build_parts_json?: string } | undefined;
      const mergedParts = mergeBuildParts(curRow?.build_parts_json, {
        ...renderRes.buildParts,
        video: { status: 'ready', provider: renderRes.encoder, updated_at: doneAt },
      });
      db.prepare(
        `UPDATE content_projects
         SET rendered_path = ?, subtitle_path = ?, thumbnail_path = ?,
             narration_path = ?, narration_status = ?, narration_error = ?, narration_provider = ?,
             video_status = 'ready', video_error = NULL, build_parts_json = ?,
             render_encoder = ?, subtitle_style = ?, status = 'ready', updated_at = ?
         WHERE id = ?`,
      ).run(
        renderRes.outputPath,
        renderRes.subtitlePath,
        renderRes.thumbnailPath,
        renderRes.narrationPath,
        renderRes.narrationStatus,
        renderRes.narrationError,
        renderRes.narrationProvider,
        JSON.stringify(mergedParts),
        renderRes.encoder,
        subtitleStyle,
        doneAt,
        project.id,
      );
      const qg = await runContentQualityGate(db, uid, project.id, { persist: true, notifyOnFail: true }).catch(() => null);
      const finalStage =
        renderRes.narrationStatus === 'failed'
          ? 'rendered_voiceover_failed'
          : renderRes.narrationStatus === 'offline_fallback'
            ? 'rendered_offline_voice'
            : 'rendered';
      const finalReason =
        renderRes.narrationStatus === 'failed'
          ? `Video built, but voiceover failed (${(renderRes.narrationError || 'TTS error').slice(0, 120)}). Click Retry Voiceover to attach audio.`
          : 'Video built successfully.';
      db.prepare("UPDATE publishing_jobs SET status = 'ready', stage = ?, progress = 100, status_reason = ?, updated_at = ? WHERE id = ?").run(
        finalStage,
        finalReason,
        doneAt,
        jobId,
      );
      res.json({
        job_id: jobId,
        content_id: project.id,
        encoder: renderRes.encoder,
        render_mode: renderRes.mode,
        aspect_ratio: renderAspectRatio,
        narration_included: renderRes.narrationIncluded,
        narration_status: renderRes.narrationStatus,
        narration_error: renderRes.narrationError,
        narration_provider: renderRes.narrationProvider,
        video_status: 'ready',
        build_parts: mergedParts,
        scene_count: renderRes.sceneCount,
        visual_sources: renderRes.visualSources,
        subtitle_style: subtitleStyle,
        caption_alignment: renderRes.narrationIncluded ? 'audio_duration_synced' : 'estimated_from_script',
        url: `/api/exports/${project.channel_id}/${project.id}`,
        subtitle_url: `/api/exports/${project.channel_id}/${project.id}/subtitles`,
        thumbnail_url: renderRes.thumbnailPath ? `/api/exports/${project.channel_id}/${project.id}/thumbnail` : null,
        quality_gate: qg,
      });
    } catch (err) {
      const msg = redactSecrets(err);
      const failAt = nowIso();
      db.prepare("UPDATE publishing_jobs SET status = 'failed', error = ?, status_reason = ?, updated_at = ? WHERE id = ?").run(
        msg.slice(0, 800),
        'Video build failed; saved voiceover/script preserved for Retry Video Build.',
        failAt,
        jobId,
      );
      const curRow = db
        .prepare('SELECT build_parts_json FROM content_projects WHERE id = ? AND owner_uid = ?')
        .get(project.id, uid) as { build_parts_json?: string } | undefined;
      const mergedFail = mergeBuildParts(curRow?.build_parts_json, {
        video: { status: 'failed', error: msg.slice(0, 400), updated_at: failAt },
      });
      db.prepare("UPDATE content_projects SET status = 'failed', video_status = 'failed', video_error = ?, build_parts_json = ?, updated_at = ? WHERE id = ?").run(
        msg.slice(0, 500),
        JSON.stringify(mergedFail),
        failAt,
        project.id,
      );
      res.status(500).json({ detail: msg, job_id: jobId, build_parts: mergedFail });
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
        contentFormat:
          typeof req.body?.content_format === 'string'
            ? (req.body.content_format as 'short' | 'shorts' | 'long_video' | 'long_form' | 'storyteller')
            : undefined,
        timezone: typeof req.body?.timezone === 'string' ? req.body.timezone : undefined,
        audience: typeof req.body?.audience === 'string' ? req.body.audience : undefined,
        cta: typeof req.body?.cta === 'string' ? req.body.cta : undefined,
        angle: typeof req.body?.angle === 'string' ? req.body.angle : undefined,
        language: typeof req.body?.language === 'string' ? req.body.language : undefined,
        tone: typeof req.body?.tone === 'string' ? req.body.tone : undefined,
        durationSeconds: req.body?.duration_seconds ? Number(req.body.duration_seconds) : undefined,
        subtitleStyle: typeof req.body?.subtitle_style === 'string' ? req.body.subtitle_style : undefined,
        presenterMode:
          typeof req.body?.presenter_mode === 'string' &&
          ['auto', 'character_only', 'photo_first'].includes(req.body.presenter_mode)
            ? (req.body.presenter_mode as 'auto' | 'character_only' | 'photo_first')
            : undefined,
        trainingProfileId:
          req.body?.training_profile_id !== undefined && req.body?.training_profile_id !== null && req.body?.training_profile_id !== ''
            ? Number(req.body.training_profile_id)
            : undefined,
        autoResearch: req.body?.auto_research !== false,
        autoRender: req.body?.auto_render !== false,
        includeNarration: Boolean(req.body?.include_narration),
        autoPublish: typeof req.body?.auto_publish === 'boolean' ? req.body.auto_publish : undefined,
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
      tenant_id: string;
      title: string;
      caption_text: string;
      script: string;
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
          "UPDATE content_projects SET approval_status = 'approved', approved_at = COALESCE(approved_at, ?), approved_by = ?, auto_publish = ?, updated_at = ? WHERE id = ? AND owner_uid = ?",
        ).run(now, `human:${uid}`, scheduleLive ? 1 : 0, now, p.id, uid);
        if (p.platform === 'youtube' || p.platform === 'instagram') {
          const contentSha256 = computePublishContentHash({
            contentId: p.id,
            channelId: p.channel_id,
            platform: p.platform,
            title: p.title,
            caption: p.caption_text || '',
            script: p.script || '',
            renderedPath: p.rendered_path || '',
          });
          recordHumanPublishApproval(db, {
            tenantId: p.tenant_id || '',
            ownerUid: uid,
            channelId: p.channel_id,
            contentId: p.id,
            platform: p.platform,
            contentSha256,
            approverUid: uid,
            approverRole: req.authUser!.role,
            actorType: 'human',
            decision: 'approved',
            note: 'Recorded via approve-and-schedule endpoint',
            ttlSeconds: 86400,
          });
        }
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
              createDeterministicIdempotencyKey({
                ownerUid: uid,
                channelId: p.channel_id,
                contentId: p.id,
                platform: 'youtube',
                jobType: 'publish_youtube',
                scheduledSlot: p.scheduled_publish_at || 'auto',
              }),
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
              createDeterministicIdempotencyKey({
                ownerUid: uid,
                channelId: p.channel_id,
                contentId: p.id,
                platform: 'instagram',
                jobType: 'publish_instagram',
                scheduledSlot: p.scheduled_publish_at || 'auto',
              }),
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
      let safePath = '';
      try {
        safePath = resolveConfinedStudioFile(EXPORTS_DIR, project.rendered_path, { expectedOwnerUid: uid });
      } catch {
        return res.status(409).json({ detail: 'Rendered MP4 missing or invalid on this server. Re-render the video and try again.' });
      }
      if (!fs.existsSync(safePath)) {
        return res.status(409).json({ detail: 'Rendered MP4 missing on disk.' });
      }
      const uploaded = await stageVideoToGeminiDefaultFiles({
        filePath: safePath,
        displayName: `${project.title || 'Studio Render'} (#${project.id})`,
      });
      const expiresAt = uploaded.expirationTime || new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
      db.prepare(
        'UPDATE content_projects SET gemini_file_name = ?, gemini_file_uri = ?, gemini_file_expires_at = ?, updated_at = ? WHERE id = ? AND owner_uid = ?',
      ).run(uploaded.name, uploaded.uri, expiresAt, nowIso(), contentId, uid);
      addOwnerLog(db, uid, 'storage', `Uploaded rendered MP4 #${contentId} to free Gemini Files bucket (expires ${expiresAt}).`);
      res.json({ ...uploaded, expirationTime: expiresAt });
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
        const safePath = resolveConfinedStudioFile(EXPORTS_DIR, project.rendered_path, { expectedOwnerUid: uid });
        fs.rmSync(safePath, { force: true });
      } catch {
        // ignore
      }
    }
    if (project.subtitle_path) {
      try {
        const safeSrtPath = resolveConfinedStudioFile(EXPORTS_DIR, project.subtitle_path, { expectedOwnerUid: uid });
        fs.rmSync(safeSrtPath, { force: true });
      } catch {
        // ignore
      }
    }
    const clearNarration = req.query.include_narration === 'true' || req.query.include_narration === '1';
    if (clearNarration) {
      const narrRow = db
        .prepare('SELECT narration_path FROM content_projects WHERE id = ? AND owner_uid = ?')
        .get(contentId, uid) as { narration_path?: string | null } | undefined;
      if (narrRow?.narration_path) {
        try {
          const safeNarr = resolveConfinedStudioFile(EXPORTS_DIR, narrRow.narration_path, { expectedOwnerUid: uid });
          fs.rmSync(safeNarr, { force: true });
        } catch {
          // ignore
        }
      }
      db.prepare(
        "UPDATE content_projects SET rendered_path = NULL, subtitle_path = NULL, narration_path = NULL, narration_status = 'pending', narration_error = NULL, video_status = 'pending', video_error = NULL, render_encoder = NULL, staged_video_url = NULL, staged_storage_path = NULL, gemini_file_name = NULL, gemini_file_uri = NULL, gemini_file_expires_at = NULL, status = 'draft', updated_at = ? WHERE id = ? AND owner_uid = ?",
      ).run(nowIso(), contentId, uid);
    } else {
      db.prepare(
        "UPDATE content_projects SET rendered_path = NULL, subtitle_path = NULL, video_status = 'pending', video_error = NULL, render_encoder = NULL, staged_video_url = NULL, staged_storage_path = NULL, gemini_file_name = NULL, gemini_file_uri = NULL, gemini_file_expires_at = NULL, status = 'draft', updated_at = ? WHERE id = ? AND owner_uid = ?",
      ).run(nowIso(), contentId, uid);
    }
    res.json({ cleaned: true, narration_preserved: !clearNarration });
  });

  app.post('/api/exports/:channel_id/:content_id/media-token', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const contentId = Number(req.params.content_id);
    if (!Number.isInteger(channelId) || channelId <= 0 || !Number.isInteger(contentId) || contentId <= 0) {
      return res.status(400).json({ detail: 'Invalid channel or content ID' });
    }
    const project = db
      .prepare('SELECT rendered_path, staged_video_url FROM content_projects WHERE id = ? AND channel_id = ? AND owner_uid = ?')
      .get(contentId, channelId, uid) as { rendered_path: string | null; staged_video_url: string | null } | undefined;
    if (!project || (!project.rendered_path && !project.staged_video_url)) {
      return res.status(404).json({ detail: 'Rendered export not found for this user' });
    }
    if (project.rendered_path) {
      try {
        const safePath = resolveConfinedStudioFile(EXPORTS_DIR, project.rendered_path, { expectedOwnerUid: uid });
        if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
          const mt = signMediaAccessToken({ uid, chid: channelId, cid: contentId, kind: 'video' }, 600);
          return res.json({
            url: `/api/exports/${channelId}/${contentId}?mt=${encodeURIComponent(mt)}`,
            expires_in: 600,
          });
        }
      } catch {
        // fall through to staged_video_url or 404
      }
    }
    if (project.staged_video_url) {
      return res.json({ url: project.staged_video_url, expires_in: 600 });
    }
    return res.status(404).json({ detail: 'Export file missing on disk' });
  });

  app.get('/api/exports/:channel_id/:content_id', async (req: AuthedRequest, res, next) => {
    const channelId = Number(req.params.channel_id);
    const contentId = Number(req.params.content_id);
    if (!Number.isInteger(channelId) || channelId <= 0 || !Number.isInteger(contentId) || contentId <= 0) {
      return res.status(400).json({ detail: 'Invalid channel or content ID' });
    }

    const mediaToken = typeof req.query.mt === 'string' ? req.query.mt.trim() : '';
    let resolvedUid = '';
    if (mediaToken) {
      try {
        const payload = verifyMediaAccessToken(mediaToken, { channelId, contentId, kind: 'video' });
        resolvedUid = payload.uid;
      } catch (err) {
        return res.status(401).json({ detail: err instanceof Error ? err.message : 'Invalid or expired media token' });
      }
    } else {
      let authed = false;
      await new Promise<void>((resolve) => {
        requireAuth(req, res, (err?: unknown) => {
          if (!err && req.authUser?.uid) authed = true;
          resolve();
        });
      });
      if (!authed || !req.authUser?.uid) {
        if (!res.headersSent) {
          return res.status(401).json({ detail: 'Authorization Bearer token is required' });
        }
        return;
      }
      resolvedUid = req.authUser.uid;
    }

    const project = db
      .prepare('SELECT rendered_path, staged_video_url FROM content_projects WHERE id = ? AND channel_id = ? AND owner_uid = ?')
      .get(contentId, channelId, resolvedUid) as { rendered_path: string | null; staged_video_url: string | null } | undefined;
    if (!project || !project.rendered_path) {
      return res.status(404).json({ detail: 'Rendered export not found for this user' });
    }
    let safePath = '';
    try {
      safePath = resolveConfinedStudioFile(EXPORTS_DIR, project.rendered_path, { expectedOwnerUid: resolvedUid });
    } catch {
      return res.status(403).json({ detail: 'Access denied' });
    }
    try {
      if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
        return res.status(404).json({ detail: 'Export file missing on disk' });
      }
    } catch (err) {
      return res.status(500).json({ detail: redactSecrets(err) || 'Failed to inspect export file' });
    }

    const handleSendErr = (err?: Error | null) => {
      if (!err) return;
      if (res.headersSent) return;
      const code = (err as { code?: string; statusCode?: number; status?: number }).code;
      const status = (err as { statusCode?: number; status?: number }).statusCode || (err as { status?: number }).status;
      if (code === 'ENOENT') {
        res.status(404).json({ detail: 'Export file missing on disk' });
        return;
      }
      if (status === 416) {
        res.status(416).json({ detail: 'Requested byte range is not satisfiable' });
        return;
      }
      if (code === 'ECONNABORTED' || code === 'ECONNRESET') {
        return;
      }
      res.status(status && status >= 400 && status < 600 ? status : 500).json({
        detail: redactSecrets(err) || 'Failed to stream rendered export',
      });
    };

    try {
      res.setHeader('Cache-Control', 'private, max-age=300');
      if (req.query.download === '1') {
        return res.download(safePath, `content-${contentId}.mp4`, handleSendErr);
      }
      return res.sendFile(safePath, { dotfiles: 'deny' }, handleSendErr);
    } catch (err) {
      if (!res.headersSent) {
        return res.status(500).json({ detail: redactSecrets(err) || 'Failed to stream rendered export' });
      }
      return next(err);
    }
  });

  app.get('/api/exports/:channel_id/:content_id/subtitles', requireAuth, (req: AuthedRequest, res) => {
    try {
      const uid = req.authUser!.uid;
      const channelId = Number(req.params.channel_id);
      const contentId = Number(req.params.content_id);
      if (!Number.isInteger(channelId) || channelId <= 0 || !Number.isInteger(contentId) || contentId <= 0) {
        return res.status(400).json({ detail: 'Invalid channel or content ID' });
      }
      const project = db
        .prepare(
          'SELECT id, title, topic, hook, duration_seconds, script, scenes_json, subtitle_path, subtitle_style FROM content_projects WHERE id = ? AND channel_id = ? AND owner_uid = ?',
        )
        .get(contentId, channelId, uid) as
        | {
            id: number;
            title: string;
            topic: string;
            hook: string;
            duration_seconds: number;
            script: string;
            scenes_json: string;
            subtitle_path: string | null;
            subtitle_style: string | null;
          }
        | undefined;
      if (!project) {
        return res.status(404).json({ detail: 'Content subtitles not found for this user' });
      }

      let suggestedScenes: Array<Record<string, unknown>> = [];
      try {
        const parsed = JSON.parse(project.scenes_json || '[]');
        suggestedScenes = Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
      } catch {
        suggestedScenes = [];
      }

      let srtContent = '';
      if (project.subtitle_path) {
        try {
          const safeSrt = resolveConfinedStudioFile(EXPORTS_DIR, project.subtitle_path, { expectedOwnerUid: uid });
          if (fs.existsSync(safeSrt) && fs.statSync(safeSrt).isFile()) {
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
          suggestedScenes,
        });
      }

      const fmt = String(req.query.format || '').trim().toLowerCase();
      if (fmt === 'json') {
        const segments = extractCaptionSegments({
          duration: project.duration_seconds || 35,
          title: project.title,
          hook: project.hook,
          scriptText: project.script,
          suggestedScenes,
        }).map((seg) => {
          const teaching = deriveSceneTeachingContent(seg, project.topic || project.title || 'Key Insight');
          return {
            index: seg.index,
            start: seg.start,
            end: seg.end,
            text: seg.main,
            header_badge: teaching.headerBadge,
            key_term: teaching.keyTerm,
            term_explanation: teaching.termExplanation,
            relevant_example: teaching.relevantExample,
            emotion: seg.emotion || 'confident',
            action: seg.action || 'explaining',
          };
        });
        return res.json({
          content_id: project.id,
          subtitle_style: project.subtitle_style || 'Bold',
          vtt: srtToWebVtt(srtContent),
          srt: srtContent,
          segments,
        });
      }

      if (fmt === 'vtt') {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        if (req.query.download === '1') {
          res.setHeader('Content-Disposition', `attachment; filename="content-${contentId}.vtt"`);
        }
        return res.send(srtToWebVtt(srtContent));
      }

      res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
      if (req.query.download === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="content-${contentId}.srt"`);
      }
      return res.send(srtContent);
    } catch (err) {
      return res.status(500).json({ detail: redactSecrets(err) || 'Failed to generate subtitles' });
    }
  });

  // --- Batch-Wise Pipeline Aggregation (Scripts -> Videos -> Ready/Published) ---
  app.get('/api/batches', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare(
        `SELECT cp.id, cp.channel_id, cp.batch_id, cp.title, cp.topic, cp.hook, cp.duration_seconds,
                cp.content_format, cp.aspect_ratio, cp.scenes_json, cp.status, cp.approval_status,
                cp.script, cp.rendered_path, cp.staged_video_url, cp.subtitle_path, cp.thumbnail_path,
                cp.narration_path, cp.narration_status, cp.narration_error, cp.narration_provider,
                cp.video_status, cp.video_error, cp.build_parts_json,
                cp.subtitle_style, cp.caption_text,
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
        const isNotCanceled = (i: Record<string, unknown>) => i.status !== 'canceled';
        const totalItems = sortedItems.length;
        const canceledCount = sortedItems.filter((i) => i.status === 'canceled').length;
        const activeTarget = Math.max(0, totalItems - canceledCount);
        const scriptsCompleted = sortedItems.filter((i) => isNotCanceled(i) && String(i.script || '').trim().length > 0).length;
        const scriptsPending = sortedItems.filter(
          (i) => String(i.script || '').trim().length === 0 && i.status !== 'canceled' && i.status !== 'failed',
        ).length;
        const videosCompleted = sortedItems.filter((i) => isNotCanceled(i) && hasItemVideo(i)).length;
        const activeJobStatuses = new Set(['pending', 'running', 'generating', 'rendering']);
        const renderJobTypes = new Set(['render', 'retry_video', 'retry_voiceover', 'retry_subtitles', 'retry_thumbnail']);
        const videosRendering = sortedItems.filter(
          (i) =>
            isNotCanceled(i) &&
            (i.status === 'rendering' ||
              (renderJobTypes.has(String(i.job_type || '')) && activeJobStatuses.has(String(i.job_status || '')))),
        ).length;
        const publishedCount = sortedItems.filter((i) => i.status === 'published').length;
        const approvedCount = sortedItems.filter((i) => isNotCanceled(i) && i.approval_status === 'approved').length;
        const failedCount = sortedItems.filter((i) => {
          if (!isNotCanceled(i)) return false;
          if (i.status === 'failed') return true;
          if (i.job_status === 'failed') {
            // Do not mark a rendered ready video as failed merely because an optional OAuth publish failed
            if (String(i.job_type || '').startsWith('publish_') && hasItemVideo(i)) return false;
            return true;
          }
          return false;
        }).length;
        const expectsRender = sortedItems.some((i) => isNotCanceled(i) && (Number(i.auto_render) === 1 || hasItemVideo(i) || renderJobTypes.has(String(i.job_type || ''))));

        let currentPhase = 'ready_for_review';
        if (canceledCount === totalItems) {
          currentPhase = 'canceled';
        } else if (activeTarget > 0 && publishedCount >= activeTarget) {
          currentPhase = 'published';
        } else if (
          scriptsPending > 0 &&
          sortedItems.some(
            (i) =>
              isNotCanceled(i) &&
              ['generate', 'retry_script'].includes(String(i.job_type || '')) &&
              activeJobStatuses.has(String(i.job_status || '')),
          )
        ) {
          currentPhase = 'generating_scripts';
        } else if (videosRendering > 0) {
          currentPhase = 'rendering_videos';
        } else if (expectsRender && videosCompleted >= activeTarget && activeTarget > 0) {
          currentPhase = 'completed';
        } else if (failedCount > 0 && scriptsPending === 0 && videosRendering === 0) {
          currentPhase = 'failed';
        }

        const activeDenom = Math.max(1, totalItems - canceledCount);
        const partialRenderFraction = sortedItems.reduce((sum, it) => {
          if (it.status === 'canceled' || hasItemVideo(it)) return sum;
          if (renderJobTypes.has(String(it.job_type || '')) && ['running', 'rendering'].includes(String(it.job_status || ''))) {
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
            channel_id: Number(it.channel_id),
            title: String(it.title || ''),
            topic: String(it.topic || ''),
            hook: String(it.hook || ''),
            script: String(it.script || ''),
            duration_seconds: Number(it.duration_seconds || 35),
            content_format: String(it.content_format || 'short'),
            aspect_ratio: String(it.aspect_ratio || '9:16'),
            suggested_scenes: (() => {
              try {
                return JSON.parse(String(it.scenes_json || '[]'));
              } catch {
                return [];
              }
            })(),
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
            has_narration: Boolean(it.narration_path),
            narration_status: String(it.narration_status || 'pending'),
            narration_error: it.narration_error ? String(it.narration_error) : null,
            narration_provider: String(it.narration_provider || ''),
            video_status: String(it.video_status || (hasItemVideo(it) ? 'ready' : 'pending')),
            video_error: it.video_error ? String(it.video_error) : null,
            has_thumbnail: Boolean(it.thumbnail_path),
            build_parts: parseBuildPartsJson(it.build_parts_json),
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
      .prepare('SELECT id, channel_id, content_id, job_type, status, history_json FROM publishing_jobs WHERE id = ? AND owner_uid = ?')
      .get(jobId, uid) as
      | { id: number; channel_id: number; content_id: number | null; job_type: string; status: string; history_json: string }
      | undefined;
    if (!job) return res.status(404).json({ detail: 'Job not found' });
    if (!['failed', 'canceled', 'needs_review', 'waiting_for_internet', 'pending'].includes(job.status)) {
      return res.status(409).json({ detail: `Cannot retry job in "${job.status}" state` });
    }
    if (job.content_id && job.job_type.startsWith('publish_')) {
      const platform = job.job_type === 'publish_youtube' ? 'youtube' : 'instagram';
      const existingPost = db
        .prepare('SELECT platform_post_id, platform_url FROM published_posts WHERE owner_uid = ? AND channel_id = ? AND content_id = ? AND platform = ?')
        .get(uid, job.channel_id, job.content_id, platform) as { platform_post_id: string; platform_url: string } | undefined;
      if (existingPost?.platform_post_id) {
        return res.status(409).json({ detail: `Already published (${existingPost.platform_url || existingPost.platform_post_id}). Duplicate retry blocked.` });
      }
    }
    const ts = nowIso();
    const nextStatus = job.job_type.startsWith('publish_') ? 'scheduled' : 'pending';
    const history = JSON.parse(job.history_json || '[]') as Array<{ at: string; event: string }>;
    history.push({ at: ts, event: `Manual retry requested from ${job.status} -> ${nextStatus} (attempts reset to 0).` });
    db.prepare(
      `UPDATE publishing_jobs
       SET status = ?, stage = 'manual_retry_queued', attempts = 0,
           error = NULL, last_error_code = NULL, is_permanent_error = 0,
           status_reason = 'Manual retry queued', network_blocked_at = NULL,
           next_retry_at = NULL, dead_letter_at = NULL,
           history_json = ?, updated_at = ?
       WHERE id = ? AND owner_uid = ?`,
    ).run(nextStatus, JSON.stringify(history.slice(-30)), ts, jobId, uid);
    if (job.content_id && ['generate', 'retry_script', 'render', 'retry_video'].includes(job.job_type)) {
      db.prepare("UPDATE content_projects SET status = CASE WHEN status = 'failed' THEN 'draft' ELSE status END, updated_at = ? WHERE id = ? AND owner_uid = ?").run(
        ts,
        job.content_id,
        uid,
      );
    }
    if (getAutomationRuntimeControl(db) === 'running') {
      void processNextPendingJob(db);
    }
    res.json({ id: jobId, status: nextStatus });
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
              `SELECT id FROM publishing_jobs WHERE owner_uid = ? AND id IN (${jobIds.map(() => '?').join(',')}) AND status IN ('pending', 'running', 'generating', 'rendering', 'uploading', 'scheduled', 'waiting_for_internet')`,
            )
            .all(uid, ...jobIds) as Array<{ id: number }>)
        : (db
            .prepare("SELECT id FROM publishing_jobs WHERE owner_uid = ? AND status IN ('pending', 'running', 'generating', 'rendering', 'uploading', 'scheduled', 'waiting_for_internet')")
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

  app.get('/api/scheduler/status', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const queryTz = typeof req.query.timezone === 'string' ? req.query.timezone.trim() : '';
    const queryChannelId = req.query.channel_id ? Number(req.query.channel_id) : null;
    const userChannels = db
      .prepare(
        'SELECT id, name, timezone, publish_window_start, publish_window_end, schedule_timer_time, active FROM channels WHERE owner_uid = ? ORDER BY created_at DESC',
      )
      .all(uid) as Array<{
      id: number;
      name: string;
      timezone: string;
      publish_window_start: string;
      publish_window_end: string;
      schedule_timer_time?: string;
      active: number;
    }>;
    const focusedChannel =
      (queryChannelId ? userChannels.find((c) => c.id === queryChannelId) : null) || userChannels[0] || null;
    const selectedTz =
      queryTz && isValidIanaTimeZone(queryTz)
        ? queryTz
        : normalizeTimezone(focusedChannel?.timezone || userSettings.timezone, config.timezone);

    const timer = computeScheduleTimerSnapshot({
      timezone: selectedTz,
      publishWindowStart: focusedChannel?.publish_window_start || '09:00',
      publishWindowEnd: focusedChannel?.publish_window_end || '21:00',
      scheduleTimerTime: focusedChannel?.schedule_timer_time || undefined,
    });
    const channelTimers = userChannels.map((ch) => ({
      channel_id: ch.id,
      channel_name: ch.name,
      active: Boolean(ch.active),
      ...computeScheduleTimerSnapshot({
        timezone: ch.timezone || selectedTz,
        publishWindowStart: ch.publish_window_start,
        publishWindowEnd: ch.publish_window_end,
        scheduleTimerTime: ch.schedule_timer_time || undefined,
      }),
    }));

    res.json({
      paused: isSchedulerPaused(),
      timezone: selectedTz,
      timer,
      channel_timers: channelTimers,
    });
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
    const effectiveGeminiModel =
      (userSettings.gemini_model || config.geminiModel || (config.geminiApiKey ? config.geminiAgentModel : '') || '').trim();
    const reportDeliveryMode = getConfiguredReportDeliveryMode();
    res.json({
      simulation_mode: Boolean(userSettings.simulation_mode),
      automation_enabled: Boolean(userSettings.automation_enabled),
      free_tier_only: Boolean(userSettings.free_tier_only),
      llm_provider: userSettings.llm_provider,
      gemini_model: userSettings.gemini_model || config.geminiModel || effectiveGeminiModel,
      effective_gemini_model: effectiveGeminiModel,
      ollama_url: userSettings.ollama_url || config.ollamaUrl,
      ollama_model: userSettings.ollama_model || config.ollamaModel,
      tts_provider: userSettings.tts_provider,
      tts_voice: userSettings.tts_voice || config.geminiTtsVoice || 'Kore',
      tts_effect: userSettings.tts_effect || 'studio',
      presenter_mode: userSettings.presenter_mode || 'auto',
      active_training_profile_id: userSettings.active_training_profile_id ?? null,
      cloud_purge_pending: Boolean(userSettings.cloud_purge_pending),
      cloud_purge_mode:
        userSettings.cloud_purge_pending === 2
          ? 'videos_only'
          : userSettings.cloud_purge_pending === 1
            ? 'all'
            : null,
      timezone: normalizeTimezone(userSettings.timezone, config.timezone),
      cloud_run: config.isCloudRun,
      gemini_configured: Boolean(config.geminiApiKey),
      ollama_configured: Boolean(userSettings.ollama_url || config.ollamaUrl),
      google_oauth_configured: Boolean(config.googleClientId && config.googleClientSecret),
      meta_oauth_configured: Boolean(config.metaAppId && config.metaAppSecret),
      meta_api_version: config.metaApiVersion,
      meta_fb_app_id: userSettings.meta_fb_app_id || config.metaAppId || '',
      meta_fb_config_id: userSettings.meta_fb_config_id || config.metaFbConfigId || '',
      meta_oauth_status: getMetaOAuthDiagnostics(
        userSettings.meta_fb_config_id || config.metaFbConfigId,
        userSettings.meta_fb_app_id || config.metaAppId,
      ),
      instagram_server_token_configured: Boolean(config.instagramAccessToken),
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
      routing_mode: normalizeRoutingMode(userSettings.routing_mode, 'intelligent'),
      available_routing_modes: ROUTING_MODES,
      ollama_timeout_ms: userSettings.ollama_timeout_ms || 45000,
      cloud_fallback_enabled: Boolean(userSettings.cloud_fallback_enabled ?? 1),
      local_fallback_enabled: Boolean(userSettings.local_fallback_enabled ?? 1),
      report_email: userSettings.report_email || req.authUser?.email || '',
      daily_report_enabled: Boolean(userSettings.daily_report_enabled ?? 1),
      report_delivery_mode: reportDeliveryMode,
      smtp_configured: reportDeliveryMode === 'resend' || reportDeliveryMode === 'smtp',
      emergency_stop: Boolean(userSettings.emergency_stop ?? 0),
    });
  });

  // --- Offline-First Automation Control Center ---
  app.get('/api/ollama/models', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const settings = getOrInitUserSettings(db, uid);
    if (!config.enableLegacyOllama) {
      return res.status(503).json({
        online: false,
        url: '',
        models: [],
        selected_model: settings.ollama_model || config.ollamaModel || '',
        latency_ms: null,
        error: 'Legacy Ollama is disabled in cloud/production mode (Gemini Cloud AI active).',
        code: 'LEGACY_OLLAMA_DISABLED',
      });
    }
    const requestedUrl = typeof req.query.url === 'string' && req.query.url.trim() ? req.query.url.trim() : settings.ollama_url || config.ollamaUrl;
    if (requestedUrl) {
      try {
        validateOllamaUrl(requestedUrl);
      } catch (err) {
        return res.status(400).json({
          online: false,
          url: '',
          models: [],
          selected_model: settings.ollama_model || config.ollamaModel || '',
          latency_ms: null,
          error: redactSecrets(err instanceof Error ? err.message : 'Invalid or blocked Ollama URL.'),
        });
      }
    }
    const info = await probeOllamaModels(requestedUrl, options?.fetchFn || fetch);
    res.json({
      online: info.online,
      url: info.url,
      models: info.models,
      selected_model: settings.ollama_model || config.ollamaModel || '',
      latency_ms: info.latencyMs,
      error: info.error ? redactSecrets(info.error) : null,
    });
  });

  app.get('/api/automation/dashboard', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const runtime = getRuntimeState(db);
    let ollamaModels: string[] = [];
    try {
      const parsed = JSON.parse(runtime.ollama_models_json || '[]');
      ollamaModels = Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      ollamaModels = [];
    }
    const [toolchain, localTts] = await Promise.all([
      detectMediaToolchain().catch(() => ({ ffmpegAvailable: false, recommendedEncoder: null, ttsConfigured: false, ttsProvider: 'none' })),
      detectLocalOfflineTts().catch(() => ({ available: false, engine: 'none' as const })),
    ]);

    const channelsRaw = db
      .prepare(
        `SELECT c.id, c.name, c.platform, c.language, c.active, c.automation_mode,
                c.posts_per_day, c.timezone, c.publish_window_start, c.publish_window_end,
                c.schedule_timer_time, c.content_format, c.ai_model_override, c.default_privacy_status,
                c.execution_preference,
                pa.connected AS account_connected, pa.account_label, pa.account_type,
                pa.expires_at AS token_expires_at, pa.last_error AS account_last_error
         FROM channels c
         LEFT JOIN platform_accounts pa ON pa.channel_id = c.id AND pa.owner_uid = c.owner_uid
         WHERE c.owner_uid = ?
         ORDER BY c.id ASC`,
      )
      .all(uid) as Array<Record<string, unknown>>;

    const channels = channelsRaw.map((ch) => ({
      id: Number(ch.id),
      name: String(ch.name),
      platform: String(ch.platform),
      language: String(ch.language || 'English'),
      active: Boolean(ch.active),
      automation_mode: String(ch.automation_mode || 'manual'),
      posts_per_day: Number(ch.posts_per_day || 1),
      timezone: String(ch.timezone || userSettings.timezone || 'Asia/Kolkata'),
      publish_window_start: String(ch.publish_window_start || '09:00'),
      publish_window_end: String(ch.publish_window_end || '21:00'),
      schedule_timer_time: String(ch.schedule_timer_time || ''),
      content_format: String(ch.content_format || 'short'),
      ai_model_override: String(ch.ai_model_override || ''),
      default_privacy_status: String(ch.default_privacy_status || 'private'),
      execution_preference: String(ch.execution_preference || 'auto'),
      account_connected: Boolean(ch.account_connected),
      account_label: String(ch.account_label || ''),
      account_type: String(ch.account_type || ''),
      token_expires_at: ch.token_expires_at ? String(ch.token_expires_at) : null,
      account_last_error: ch.account_last_error ? String(ch.account_last_error) : null,
    }));

    const statusCountsRows = db
      .prepare('SELECT status, COUNT(*) AS cnt FROM publishing_jobs WHERE owner_uid = ? GROUP BY status')
      .all(uid) as Array<{ status: string; cnt: number }>;
    const statusCounts: Record<string, number> = {
      draft: 0,
      pending: 0,
      generating: 0,
      rendering: 0,
      running: 0,
      ready: 0,
      scheduled: 0,
      waiting_for_internet: 0,
      uploading: 0,
      published: 0,
      failed: 0,
      needs_review: 0,
      canceled: 0,
    };
    for (const row of statusCountsRows) {
      statusCounts[row.status] = Number(row.cnt || 0);
    }

    const jobsRaw = db
      .prepare(
        `SELECT j.id, j.channel_id, c.name AS channel_name, c.platform, j.content_id,
                p.title AS content_title, p.approval_status,
                p.rendered_path, p.staged_video_url, p.narration_path, p.narration_status,
                p.narration_error, p.narration_provider, p.video_status, p.video_error,
                p.subtitle_path, p.thumbnail_path, p.build_parts_json,
                j.job_type, j.status, j.stage,
                j.progress, j.priority, j.scheduled_at, j.original_scheduled_at, j.next_retry_at,
                j.attempts, j.max_attempts, j.error, j.last_error_code, j.is_permanent_error,
                j.status_reason, j.network_blocked_at, j.external_post_id, j.external_post_url,
                j.platform_post_id, j.platform_url, j.execution_target, j.logs_json, j.updated_at, j.created_at
         FROM publishing_jobs j
         LEFT JOIN channels c ON c.id = j.channel_id
         LEFT JOIN content_projects p ON p.id = j.content_id
         WHERE j.owner_uid = ?
         ORDER BY j.updated_at DESC, j.id DESC
         LIMIT 150`,
      )
      .all(uid) as Array<Record<string, unknown>>;

    const jobs = jobsRaw.map((j) => {
      let logs: string[] = [];
      try {
        const parsed = JSON.parse(String(j.logs_json || '[]'));
        if (Array.isArray(parsed)) logs = parsed.slice(-12).map(String);
      } catch {
        logs = [];
      }
      return {
        ...j,
        priority: Number(j.priority ?? 100),
        has_rendered_video: Boolean(j.rendered_path || j.staged_video_url),
        has_narration: Boolean(j.narration_path),
        has_subtitles: Boolean(j.subtitle_path),
        has_thumbnail: Boolean(j.thumbnail_path),
        narration_status: String(j.narration_status || 'pending'),
        narration_error: j.narration_error ? String(j.narration_error) : null,
        narration_provider: String(j.narration_provider || ''),
        video_status: String(j.video_status || (j.rendered_path || j.staged_video_url ? 'ready' : 'pending')),
        video_error: j.video_error ? String(j.video_error) : null,
        build_parts: parseBuildPartsJson(j.build_parts_json),
        logs,
      };
    });

    const partialStats = db
      .prepare(
        `SELECT
           SUM(CASE WHEN narration_status = 'failed' THEN 1 ELSE 0 END) AS voiceover_failed,
           SUM(CASE WHEN video_status = 'failed' THEN 1 ELSE 0 END) AS video_failed,
           SUM(CASE WHEN narration_status = 'failed' AND (rendered_path IS NOT NULL OR staged_video_url IS NOT NULL) THEN 1 ELSE 0 END) AS partial_failures
         FROM content_projects
         WHERE owner_uid = ? AND status != 'canceled'`,
      )
      .get(uid) as { voiceover_failed?: number; video_failed?: number; partial_failures?: number } | undefined;

    const pendingBackoff = (
      db
        .prepare("SELECT COUNT(*) AS cnt FROM publishing_jobs WHERE owner_uid = ? AND status = 'pending' AND next_retry_at IS NOT NULL AND next_retry_at > ?")
        .get(uid, nowIso()) as { cnt?: number } | undefined
    )?.cnt || 0;

    const lastPublished = db
      .prepare(
        `SELECT pp.id, pp.channel_id, c.name AS channel_name, pp.content_id, p.title AS content_title,
                pp.platform, pp.platform_post_id, pp.platform_url, pp.published_at
         FROM published_posts pp
         LEFT JOIN channels c ON c.id = pp.channel_id
         LEFT JOIN content_projects p ON p.id = pp.content_id
         WHERE pp.owner_uid = ?
         ORDER BY pp.published_at DESC
         LIMIT 1`,
      )
      .get(uid) as Record<string, unknown> | undefined;

    const nextScheduled = db
      .prepare(
        `SELECT j.id, j.channel_id, c.name AS channel_name, c.platform, j.content_id, p.title AS content_title,
                j.job_type, j.status, j.scheduled_at, j.original_scheduled_at
         FROM publishing_jobs j
         LEFT JOIN channels c ON c.id = j.channel_id
         LEFT JOIN content_projects p ON p.id = j.content_id
         WHERE j.owner_uid = ?
           AND j.status IN ('scheduled', 'waiting_for_internet', 'pending')
           AND j.job_type LIKE 'publish_%'
         ORDER BY COALESCE(j.original_scheduled_at, j.scheduled_at, j.created_at) ASC
         LIMIT 1`,
      )
      .get(uid) as Record<string, unknown> | undefined;

    res.json({
      automation_state: getAutomationRuntimeControl(db),
      global_automation_enabled: Boolean(userSettings.automation_enabled),
      simulation_mode: Boolean(userSettings.simulation_mode),
      emergency_stop: Boolean(userSettings.emergency_stop ?? 0),
      routing_mode: String(userSettings.routing_mode || 'intelligent'),
      ollama_selected_model: String(userSettings.ollama_model || config.ollamaModel || ''),
      gemini_status: getGeminiQuotaStatus(db),
      connectivity: {
        internet_online: Boolean(runtime.internet_online),
        youtube_api_status: runtime.youtube_api_status,
        instagram_api_status: runtime.instagram_api_status,
        ollama_online: Boolean(runtime.ollama_online),
        ollama_url: runtime.ollama_url || userSettings.ollama_url || config.ollamaUrl || '',
        ollama_models: ollamaModels,
        last_connectivity_check_at: runtime.last_connectivity_check_at,
        last_internet_recovery_at: runtime.last_internet_recovery_at,
        last_daily_workflow_at: runtime.last_daily_workflow_at,
        last_error: runtime.last_error,
      },
      summary: {
        total_channels: channels.length,
        connected_channels: channels.filter((c) => c.account_connected).length,
        active_automated_channels: channels.filter((c) => c.active && c.automation_mode !== 'manual').length,
        ai_generation_active: statusCounts.generating,
        rendering_queue: statusCounts.rendering + statusCounts.pending,
        scheduled_videos: statusCounts.scheduled,
        offline_publish_queue: statusCounts.waiting_for_internet,
        uploading: statusCounts.uploading,
        published_videos: statusCounts.published,
        failed_jobs: statusCounts.failed,
        needs_review_jobs: statusCounts.needs_review,
        ready_jobs: statusCounts.ready,
        voiceover_failed: Number(partialStats?.voiceover_failed || 0),
        video_failed: Number(partialStats?.video_failed || 0),
        partial_failures: Number(partialStats?.partial_failures || 0),
        pending_backoff: Number(pendingBackoff || 0),
      },
      free_backend_status: {
        ffmpeg_available: Boolean(toolchain.ffmpegAvailable),
        recommended_encoder: toolchain.recommendedEncoder || null,
        local_tts_available: Boolean(localTts.available),
        local_tts_engine: localTts.engine,
        ollama_online: Boolean(runtime.ollama_online),
        legacy_ollama_enabled: Boolean(config.enableLegacyOllama),
        gemini_configured: Boolean(config.geminiApiKey),
        free_tier_only: isGeminiFreeTierOnly(Boolean(userSettings.free_tier_only)),
        tts_provider: userSettings.tts_provider || 'none',
      },
      status_counts: statusCounts,
      last_successful_publication: lastPublished || null,
      next_scheduled_publication: nextScheduled || null,
      channels,
      jobs,
    });
  });

  app.post('/api/automation/start', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const state = setAutomationRuntimeControl(db, 'running', null);
    db.prepare('UPDATE user_settings SET emergency_stop = 0, updated_at = ? WHERE owner_uid = ?').run(nowIso(), uid);
    recordAuditLog(db, {
      ownerUid: uid,
      action: 'automation.start',
      resourceType: 'system_runtime_state',
      resourceId: 1,
      details: { state },
    });
    addOwnerLog(db, uid, 'automation', 'Automation engine started.');
    options?.onAutomationWakeup?.();
    void processNextPendingJob(db);
    res.json({ ok: true, automation_state: state });
  });

  app.post('/api/automation/pause', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const state = setAutomationRuntimeControl(db, 'paused', 'Paused by operator');
    recordAuditLog(db, {
      ownerUid: uid,
      action: 'automation.pause',
      resourceType: 'system_runtime_state',
      resourceId: 1,
      details: { state },
    });
    addOwnerLog(db, uid, 'automation', 'Automation engine paused safely.', null, 'WARN');
    res.json({ ok: true, automation_state: state });
  });

  app.post('/api/automation/resume', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const state = setAutomationRuntimeControl(db, 'running', null);
    db.prepare('UPDATE user_settings SET emergency_stop = 0, updated_at = ? WHERE owner_uid = ?').run(nowIso(), uid);
    recordAuditLog(db, {
      ownerUid: uid,
      action: 'automation.resume',
      resourceType: 'system_runtime_state',
      resourceId: 1,
      details: { state },
    });
    addOwnerLog(db, uid, 'automation', 'Automation engine resumed.');
    options?.onAutomationWakeup?.();
    void processNextPendingJob(db);
    res.json({ ok: true, automation_state: state });
  });

  app.post('/api/automation/stop', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const state = setAutomationRuntimeControl(db, 'stopped', 'Stopped safely by operator');
    db.prepare('UPDATE user_settings SET emergency_stop = 1, updated_at = ? WHERE owner_uid = ?').run(nowIso(), uid);
    recordAuditLog(db, {
      ownerUid: uid,
      action: 'automation.stop',
      resourceType: 'system_runtime_state',
      resourceId: 1,
      details: { state },
    });
    addOwnerLog(db, uid, 'automation', 'Automation engine stopped safely (in-flight jobs finish without starting new ones).', null, 'WARN');
    res.json({ ok: true, automation_state: state });
  });

  app.post('/api/automation/connectivity/check', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const userSettings = getOrInitUserSettings(db, uid);
    const result = await checkConnectivityAndResume(db, {
      force: true,
      ollamaUrl: userSettings.ollama_url || config.ollamaUrl,
      fetchFn: options?.fetchFn || fetch,
    });
    if (result.recovery.resumed > 0 && getAutomationRuntimeControl(db) === 'running') {
      void processNextPendingJob(db);
    }
    res.json(result);
  });

  app.post('/api/automation/channels/:channel_id/toggle', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const ch = db
      .prepare('SELECT id, name, active, automation_mode FROM channels WHERE id = ? AND owner_uid = ?')
      .get(channelId, uid) as { id: number; name: string; active: number; automation_mode: string } | undefined;
    if (!ch) return res.status(404).json({ detail: 'Channel not found' });

    const nextActive = typeof req.body?.active === 'boolean' ? (req.body.active ? 1 : 0) : ch.active ? 0 : 1;
    const allowedModes = ['manual', 'approval', 'auto'];
    const requestedMode = typeof req.body?.automation_mode === 'string' ? req.body.automation_mode.trim().toLowerCase() : '';
    const nextMode = allowedModes.includes(requestedMode) ? requestedMode : ch.automation_mode;

    db.prepare('UPDATE channels SET active = ?, automation_mode = ?, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
      nextActive,
      nextMode,
      nowIso(),
      channelId,
      uid,
    );
    recordAuditLog(db, {
      ownerUid: uid,
      action: 'channel.automation_toggle',
      resourceType: 'channel',
      resourceId: channelId,
      details: { active: Boolean(nextActive), automation_mode: nextMode },
    });
    res.json({ id: channelId, active: Boolean(nextActive), automation_mode: nextMode });
  });

  app.patch('/api/automation/channels/:channel_id/schedule', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const ch = db
      .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
      .get(channelId, uid) as Record<string, unknown> | undefined;
    if (!ch) return res.status(404).json({ detail: 'Channel not found' });

    const nextTz =
      typeof req.body?.timezone === 'string' && req.body.timezone.trim()
        ? isValidIanaTimeZone(req.body.timezone.trim())
          ? req.body.timezone.trim()
          : null
        : String(ch.timezone || 'Asia/Kolkata');
    if (!nextTz) {
      return res.status(422).json({ detail: 'Invalid IANA timezone identifier.' });
    }
    const hhmmRe = /^\d{2}:\d{2}$/;
    const winStart =
      typeof req.body?.publish_window_start === 'string' && hhmmRe.test(req.body.publish_window_start.trim())
        ? req.body.publish_window_start.trim()
        : String(ch.publish_window_start || '09:00');
    const winEnd =
      typeof req.body?.publish_window_end === 'string' && hhmmRe.test(req.body.publish_window_end.trim())
        ? req.body.publish_window_end.trim()
        : String(ch.publish_window_end || '21:00');
    const timerTime =
      typeof req.body?.schedule_timer_time === 'string'
        ? req.body.schedule_timer_time.trim() === '' || hhmmRe.test(req.body.schedule_timer_time.trim())
          ? req.body.schedule_timer_time.trim()
          : String(ch.schedule_timer_time || '')
        : String(ch.schedule_timer_time || '');
    const postsPerDay =
      req.body?.posts_per_day !== undefined
        ? Math.min(20, Math.max(1, Math.round(Number(req.body.posts_per_day) || 1)))
        : Number(ch.posts_per_day || 1);
    const aiModelOverride =
      typeof req.body?.ai_model_override === 'string'
        ? req.body.ai_model_override.trim().slice(0, 120)
        : String(ch.ai_model_override || '');

    db.prepare(
      `UPDATE channels
       SET timezone = ?, publish_window_start = ?, publish_window_end = ?,
           schedule_timer_time = ?, posts_per_day = ?, ai_model_override = ?, updated_at = ?
       WHERE id = ? AND owner_uid = ?`,
    ).run(nextTz, winStart, winEnd, timerTime, postsPerDay, aiModelOverride, nowIso(), channelId, uid);

    recordAuditLog(db, {
      ownerUid: uid,
      action: 'channel.schedule_update',
      resourceType: 'channel',
      resourceId: channelId,
      details: { timezone: nextTz, publish_window_start: winStart, publish_window_end: winEnd, posts_per_day: postsPerDay, ai_model_override: aiModelOverride },
    });
    res.json({
      id: channelId,
      timezone: nextTz,
      publish_window_start: winStart,
      publish_window_end: winEnd,
      schedule_timer_time: timerTime,
      posts_per_day: postsPerDay,
      ai_model_override: aiModelOverride,
    });
  });

  app.post('/api/automation/jobs/:job_id/retry', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const jobId = Number(req.params.job_id);
    const job = db
      .prepare('SELECT id, channel_id, content_id, job_type, status, history_json FROM publishing_jobs WHERE id = ? AND owner_uid = ?')
      .get(jobId, uid) as
      | { id: number; channel_id: number; content_id: number | null; job_type: string; status: string; history_json: string }
      | undefined;
    if (!job) return res.status(404).json({ detail: 'Job not found' });
    if (!['failed', 'needs_review', 'waiting_for_internet', 'canceled', 'pending'].includes(job.status)) {
      return res.status(409).json({ detail: `Cannot retry job in "${job.status}" state.` });
    }
    if (job.content_id && job.job_type.startsWith('publish_')) {
      const platform = job.job_type === 'publish_youtube' ? 'youtube' : 'instagram';
      const existingPost = db
        .prepare('SELECT platform_post_id, platform_url FROM published_posts WHERE owner_uid = ? AND channel_id = ? AND content_id = ? AND platform = ?')
        .get(uid, job.channel_id, job.content_id, platform) as { platform_post_id: string; platform_url: string } | undefined;
      if (existingPost?.platform_post_id) {
        return res.status(409).json({ detail: `Already published (${existingPost.platform_url || existingPost.platform_post_id}). Duplicate retry blocked.` });
      }
    }
    const nextStatus = job.job_type.startsWith('publish_') ? 'scheduled' : 'pending';
    const history = JSON.parse(job.history_json || '[]') as Array<{ at: string; event: string }>;
    const ts = nowIso();
    history.push({ at: ts, event: `Manual retry requested from ${job.status} -> ${nextStatus} (attempts reset to 0).` });
    db.prepare(
      `UPDATE publishing_jobs
       SET status = ?, stage = 'manual_retry_queued', attempts = 0,
           error = NULL, last_error_code = NULL,
           is_permanent_error = 0, status_reason = 'Manual retry queued by operator',
           network_blocked_at = NULL, next_retry_at = NULL, dead_letter_at = NULL,
           history_json = ?, updated_at = ?
       WHERE id = ? AND owner_uid = ?`,
    ).run(nextStatus, JSON.stringify(history.slice(-30)), ts, jobId, uid);
    if (job.content_id && ['generate', 'retry_script', 'render', 'retry_video'].includes(job.job_type)) {
      db.prepare("UPDATE content_projects SET status = CASE WHEN status = 'failed' THEN 'draft' ELSE status END, updated_at = ? WHERE id = ? AND owner_uid = ?").run(
        ts,
        job.content_id,
        uid,
      );
    }
    recordAuditLog(db, {
      ownerUid: uid,
      action: 'automation.job_retry',
      resourceType: 'publishing_job',
      resourceId: jobId,
      details: { from: job.status, to: nextStatus },
    });
    if (getAutomationRuntimeControl(db) === 'running') {
      void processNextPendingJob(db);
    }
    res.json({ id: jobId, status: nextStatus });
  });

  // Per-part retry endpoint: retry ONLY voiceover, video build, subtitles, thumbnail, script, or full rebuild
  app.post('/api/content/:content_id/retry-part', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    const partRaw = String(req.body?.part || 'video').trim().toLowerCase();
    const allowedParts = new Set(['voiceover', 'video', 'subtitles', 'thumbnail', 'script', 'full']);
    if (!allowedParts.has(partRaw)) {
      return res.status(422).json({ detail: 'Invalid part. Use one of: voiceover, video, subtitles, thumbnail, script, full.' });
    }
    const project = db
      .prepare('SELECT id, channel_id, tenant_id, status, rendered_path, narration_path, script, build_parts_json FROM content_projects WHERE id = ? AND owner_uid = ?')
      .get(contentId, uid) as
      | {
          id: number;
          channel_id: number;
          tenant_id: string;
          status: string;
          rendered_path: string | null;
          narration_path: string | null;
          script: string;
          build_parts_json: string;
        }
      | undefined;
    if (!project) return res.status(404).json({ detail: 'Content project not found' });
    if (partRaw === 'voiceover' && !String(project.script || '').trim()) {
      return res.status(409).json({ detail: 'Script is empty. Retry the Script part first before generating voiceover.' });
    }

    const jobType =
      partRaw === 'voiceover'
        ? 'retry_voiceover'
        : partRaw === 'subtitles'
          ? 'retry_subtitles'
          : partRaw === 'thumbnail'
            ? 'retry_thumbnail'
            : partRaw === 'script'
              ? 'retry_script'
              : partRaw === 'full'
                ? 'render'
                : 'retry_video';
    const stageLabel = `queued_${jobType}`;
    const ts = nowIso();
    const reuseNarration = partRaw === 'full' ? Boolean(req.body?.reuse_narration === true) : req.body?.reuse_narration !== false;
    const ttsProvider = typeof req.body?.tts_provider === 'string' ? req.body.tts_provider.trim().toLowerCase() : 'auto';
    const allowOfflineTts = req.body?.use_offline_tts !== false && req.body?.allow_offline_tts !== false;
    const priority = req.body?.priority !== undefined ? Math.max(1, Math.min(200, Math.round(Number(req.body.priority) || 50))) : 50;

    const payload = {
      retry_part: partRaw,
      reuse_narration: reuseNarration,
      tts_provider: ['auto', 'gemini', 'local', 'elevenlabs'].includes(ttsProvider) ? ttsProvider : 'auto',
      allow_offline_tts: allowOfflineTts,
      rebuild_video_if_missing: req.body?.rebuild_video_if_missing !== false,
    };

    const idempotencyKey = createDeterministicIdempotencyKey(
      {
        ownerUid: uid,
        channelId: project.channel_id,
        contentId: project.id,
        platform: 'local',
        jobType,
        scheduledSlot: 'manual_part_retry',
      },
      `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );

    const ins = db
      .prepare(
        `INSERT INTO publishing_jobs (
           tenant_id, owner_uid, channel_id, content_id, job_type, execution_target,
           status, stage, progress, priority, attempts, max_attempts,
           status_reason, payload_json, idempotency_key, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'cloud', 'pending', ?, 0, ?, 0, 3, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.tenant_id || '',
        uid,
        project.channel_id,
        project.id,
        jobType,
        stageLabel,
        priority,
        `Queued ${partRaw} rebuild${partRaw === 'video' && project.narration_path ? ' (reusing saved voiceover)' : ''}.`,
        JSON.stringify(payload),
        idempotencyKey,
        ts,
        ts,
      );
    const jobId = Number(ins.lastInsertRowid);

    const partKey = partRaw === 'full' ? 'video' : partRaw;
    const mergedParts = mergeBuildParts(project.build_parts_json, {
      [partKey]: { status: 'pending', error: null, updated_at: ts },
    });
    const extraSql =
      partRaw === 'voiceover'
        ? ", narration_status = 'pending', narration_error = NULL, include_narration = 1"
        : partRaw === 'video' || partRaw === 'full'
          ? ", video_status = 'pending', video_error = NULL, status = CASE WHEN status = 'failed' THEN 'rendering' ELSE status END"
          : '';
    db.prepare(`UPDATE content_projects SET build_parts_json = ?${extraSql}, updated_at = ? WHERE id = ? AND owner_uid = ?`).run(
      JSON.stringify(mergedParts),
      ts,
      project.id,
      uid,
    );

    addOwnerLog(db, uid, 'pipeline', `Queued partial retry (${partRaw}) for content #${project.id} (job #${jobId}).`, project.channel_id);
    if (getAutomationRuntimeControl(db) === 'running') {
      void processNextPendingJob(db);
    }
    res.status(202).json({
      queued: true,
      job_id: jobId,
      content_id: project.id,
      part: partRaw,
      job_type: jobType,
      reusing_narration: Boolean(reuseNarration && project.narration_path),
      status: 'pending',
    });
  });

  app.post('/api/automation/jobs/retry-failed', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = req.body?.channel_id ? Number(req.body.channel_id) : null;
    const jobTypeFilter = typeof req.body?.job_type === 'string' && req.body.job_type.trim() ? req.body.job_type.trim() : null;
    const includeNeedsReview = req.body?.include_needs_review === true;
    const statuses = includeNeedsReview ? ['failed', 'needs_review'] : ['failed'];
    const ts = nowIso();

    const whereParts = [`owner_uid = ?`, `status IN (${statuses.map(() => '?').join(', ')})`];
    const whereParams: unknown[] = [uid, ...statuses];
    if (channelId && Number.isInteger(channelId) && channelId > 0) {
      whereParts.push('channel_id = ?');
      whereParams.push(channelId);
    }
    if (jobTypeFilter) {
      whereParts.push('job_type = ?');
      whereParams.push(jobTypeFilter);
    }

    const candidates = db
      .prepare(`SELECT id, channel_id, content_id, job_type FROM publishing_jobs WHERE ${whereParts.join(' AND ')}`)
      .all(...whereParams) as Array<{ id: number; channel_id: number; content_id: number | null; job_type: string }>;

    let retried = 0;
    let skippedDuplicate = 0;
    const tx = db.transaction(() => {
      for (const j of candidates) {
        if (j.content_id && j.job_type.startsWith('publish_')) {
          const platform = j.job_type === 'publish_youtube' ? 'youtube' : 'instagram';
          const pub = db
            .prepare('SELECT platform_post_id FROM published_posts WHERE owner_uid = ? AND channel_id = ? AND content_id = ? AND platform = ?')
            .get(uid, j.channel_id, j.content_id, platform) as { platform_post_id?: string } | undefined;
          if (pub?.platform_post_id) {
            skippedDuplicate += 1;
            continue;
          }
        }
        const nextStatus = j.job_type.startsWith('publish_') ? 'scheduled' : 'pending';
        db.prepare(
          `UPDATE publishing_jobs
           SET status = ?, stage = 'bulk_retry_queued', attempts = 0,
               error = NULL, last_error_code = NULL, is_permanent_error = 0,
               status_reason = 'Requeued via Retry All Failed',
               network_blocked_at = NULL, next_retry_at = NULL, dead_letter_at = NULL, updated_at = ?
           WHERE id = ? AND owner_uid = ?`,
        ).run(nextStatus, ts, j.id, uid);
        if (j.content_id && ['generate', 'retry_script', 'render', 'retry_video'].includes(j.job_type)) {
          db.prepare("UPDATE content_projects SET status = CASE WHEN status = 'failed' THEN 'draft' ELSE status END, updated_at = ? WHERE id = ? AND owner_uid = ?").run(
            ts,
            j.content_id,
            uid,
          );
        }
        retried += 1;
      }
    });
    tx();
    if (retried > 0 && getAutomationRuntimeControl(db) === 'running') {
      void processNextPendingJob(db);
    }
    res.json({ retried, skipped_duplicate: skippedDuplicate });
  });

  app.post('/api/automation/jobs/retry-offline', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const forceResume = req.body?.force === true;
    const userSettings = getOrInitUserSettings(db, uid);
    const result = await checkConnectivityAndResume(db, {
      force: true,
      ollamaUrl: userSettings.ollama_url || config.ollamaUrl,
      fetchFn: options?.fetchFn || fetch,
    });
    let forced = 0;
    if (forceResume) {
      const ts = nowIso();
      const rows = db
        .prepare("SELECT id, job_type FROM publishing_jobs WHERE owner_uid = ? AND status = 'waiting_for_internet'")
        .all(uid) as Array<{ id: number; job_type: string }>;
      for (const r of rows) {
        const nextStatus = r.job_type.startsWith('publish_') ? 'scheduled' : 'pending';
        db.prepare(
          `UPDATE publishing_jobs
           SET status = ?, stage = 'manual_offline_resume', next_retry_at = NULL,
               network_blocked_at = NULL, status_reason = 'Manually resumed from offline queue', updated_at = ?
           WHERE id = ? AND owner_uid = ?`,
        ).run(nextStatus, ts, r.id, uid);
        forced += 1;
      }
    }
    if ((result.recovery.resumed > 0 || forced > 0) && getAutomationRuntimeControl(db) === 'running') {
      void processNextPendingJob(db);
    }
    res.json({ ...result, forced_resumed: forced });
  });

  app.post('/api/automation/jobs/clear-finished', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const includeReady = req.body?.include_ready === true;
    const statuses = includeReady ? ['canceled', 'ready'] : ['canceled'];
    const info = db
      .prepare(`DELETE FROM publishing_jobs WHERE owner_uid = ? AND status IN (${statuses.map(() => '?').join(', ')})`)
      .run(uid, ...statuses);
    res.json({ cleared: info.changes });
  });

  app.post('/api/automation/jobs/:job_id/force-server', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const jobId = Number(req.params.job_id);
    const job = db
      .prepare('SELECT id, status FROM publishing_jobs WHERE id = ? AND owner_uid = ?')
      .get(jobId, uid) as { id: number; status: string } | undefined;
    if (!job) return res.status(404).json({ detail: 'Job not found' });
    const ts = nowIso();
    db.prepare(
      `UPDATE publishing_jobs
       SET execution_target = 'cloud', status = 'pending', stage = 'forced_server_queue',
           worker_id = NULL, lease_token = NULL, lease_expires_at = NULL,
           error = NULL, next_retry_at = NULL, status_reason = 'Switched from offline local worker to server backend.', updated_at = ?
       WHERE id = ? AND owner_uid = ?`,
    ).run(ts, jobId, uid);
    if (getAutomationRuntimeControl(db) === 'running') {
      void processNextPendingJob(db);
    }
    res.json({ id: jobId, execution_target: 'cloud', status: 'pending' });
  });

  app.post('/api/automation/jobs/:job_id/priority', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const jobId = Number(req.params.job_id);
    const priority = Math.max(1, Math.min(200, Math.round(Number(req.body?.priority) || 10)));
    const info = db
      .prepare('UPDATE publishing_jobs SET priority = ?, updated_at = ? WHERE id = ? AND owner_uid = ?')
      .run(priority, nowIso(), jobId, uid);
    if (info.changes === 0) return res.status(404).json({ detail: 'Job not found' });
    res.json({ id: jobId, priority });
  });

  app.post('/api/automation/daily-workflow/run', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = req.body?.channel_id ? Number(req.body.channel_id) : undefined;
    if (channelId !== undefined && (!Number.isInteger(channelId) || channelId <= 0)) {
      return res.status(422).json({ detail: 'Invalid channel_id.' });
    }
    try {
      const result = await runDailyWorkflowForOwner(db, uid, {
        channelId,
        includeReport: req.body?.include_report !== false,
        fetchFn: options?.fetchFn || fetch,
      });
      if (getAutomationRuntimeControl(db) === 'running') {
        void processNextPendingJob(db);
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ detail: err instanceof Error ? err.message : 'Daily workflow failed.' });
    }
  });

  app.post('/api/automation/cloud-ai-mode', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const currentSettings = getOrInitUserSettings(db, uid);
    const ts = nowIso();

    let targetChannelId: number | undefined;
    if (req.body?.channel_id !== undefined && req.body?.channel_id !== null && req.body?.channel_id !== '') {
      const parsedId = Number(req.body.channel_id);
      if (!Number.isInteger(parsedId) || parsedId <= 0) {
        return res.status(422).json({ detail: 'Invalid channel_id.' });
      }
      const ownedChannel = db
        .prepare('SELECT id FROM channels WHERE id = ? AND owner_uid = ?')
        .get(parsedId, uid) as { id: number } | undefined;
      if (!ownedChannel) {
        return res.status(404).json({ detail: 'Channel not found' });
      }
      targetChannelId = parsedId;
    }

    const defaultGeminiModel = (
      currentSettings.gemini_model ||
      config.geminiModel ||
      config.geminiAgentModel ||
      'gemini-4-hydrogen'
    ).trim();
    const nextLlmProvider = config.geminiApiKey ? 'gemini' : currentSettings.llm_provider || 'gemini';
    const nextTtsProvider =
      currentSettings.tts_provider === 'none' && config.geminiApiKey
        ? 'gemini'
        : currentSettings.tts_provider || (config.geminiApiKey ? 'gemini' : 'none');
    const nextSimulationMode =
      typeof req.body?.go_live === 'boolean'
        ? req.body.go_live
          ? 0
          : 1
        : currentSettings.simulation_mode;

    const nextRoutingMode = req.body?.routing_mode
      ? normalizeRoutingMode(req.body.routing_mode, 'intelligent')
      : normalizeRoutingMode(currentSettings.routing_mode, 'intelligent');

    db.prepare(
      `UPDATE user_settings
       SET automation_enabled = 1,
           emergency_stop = 0,
           llm_provider = ?,
           gemini_model = CASE WHEN COALESCE(gemini_model, '') = '' THEN ? ELSE gemini_model END,
           tts_provider = ?,
           routing_mode = ?,
           daily_report_enabled = 1,
           simulation_mode = ?,
           updated_at = ?
       WHERE owner_uid = ?`,
    ).run(nextLlmProvider, defaultGeminiModel, nextTtsProvider, nextRoutingMode, nextSimulationMode, ts, uid);

    setSchedulerPaused(false);

    const enableFullAuto = req.body?.publishing_mode === 'full_auto' && req.body?.confirm_full_auto === true;
    const updatedChannelsRes = targetChannelId
      ? enableFullAuto
        ? db
            .prepare(
              `UPDATE channels
               SET execution_preference = 'cloud',
                   automation_mode = 'auto',
                   agent_enabled = 1,
                   publishing_mode = 'full_auto',
                   approval_required = 0,
                   agent_auto_approve = 1,
                   updated_at = ?
               WHERE owner_uid = ? AND id = ? AND active = 1`,
            )
            .run(ts, uid, targetChannelId)
        : db
            .prepare(
              `UPDATE channels
               SET execution_preference = 'cloud',
                   automation_mode = 'auto',
                   agent_enabled = 1,
                   publishing_mode = 'review',
                   approval_required = 1,
                   agent_auto_approve = 0,
                   updated_at = ?
               WHERE owner_uid = ? AND id = ? AND active = 1`,
            )
            .run(ts, uid, targetChannelId)
      : enableFullAuto
        ? db
            .prepare(
              `UPDATE channels
               SET execution_preference = 'cloud',
                   automation_mode = 'auto',
                   agent_enabled = 1,
                   publishing_mode = 'full_auto',
                   approval_required = 0,
                   agent_auto_approve = 1,
                   updated_at = ?
               WHERE owner_uid = ? AND active = 1`,
            )
            .run(ts, uid)
        : db
            .prepare(
              `UPDATE channels
               SET execution_preference = 'cloud',
                   automation_mode = 'auto',
                   agent_enabled = 1,
                   publishing_mode = 'review',
                   approval_required = 1,
                   agent_auto_approve = 0,
                   updated_at = ?
               WHERE owner_uid = ? AND active = 1`,
            )
            .run(ts, uid);

    const promotedJobs = promoteStalledLocalWorkerJobsForCloudChannels(db, targetChannelId);
    addOwnerLog(
      db,
      uid,
      'automation',
      `Cloud Run Automatic + AI Mode enabled (${updatedChannelsRes.changes} channel(s), ${promotedJobs} job(s) promoted to Cloud).`,
      targetChannelId ?? null,
    );

    options?.onAutomationWakeup?.();
    void processNextPendingJob(db);

    res.json({
      ok: true,
      cloud_run: config.isCloudRun,
      updated_channels: updatedChannelsRes.changes,
      promoted_jobs: promotedJobs,
      report_delivery_mode: getConfiguredReportDeliveryMode(),
      settings: getOrInitUserSettings(db, uid),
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
    if (
      req.body?.tts_provider === 'none' ||
      req.body?.tts_provider === 'gemini' ||
      req.body?.tts_provider === 'elevenlabs' ||
      req.body?.tts_provider === 'local'
    ) {
      updates.push('tts_provider = ?');
      params.push(req.body.tts_provider);
    }
    if (typeof req.body?.tts_voice === 'string' && VALID_GEMINI_TTS_VOICES.includes(req.body.tts_voice as (typeof VALID_GEMINI_TTS_VOICES)[number])) {
      updates.push('tts_voice = ?');
      params.push(req.body.tts_voice);
    }
    if (typeof req.body?.tts_effect === 'string' && VALID_TTS_EFFECTS.includes(req.body.tts_effect as (typeof VALID_TTS_EFFECTS)[number])) {
      updates.push('tts_effect = ?');
      params.push(req.body.tts_effect);
    }
    if (['auto', 'character_only', 'photo_first'].includes(String(req.body?.presenter_mode))) {
      updates.push('presenter_mode = ?');
      params.push(String(req.body.presenter_mode));
    }
    if (req.body?.routing_mode !== undefined) {
      if (!isValidRoutingModeInput(req.body.routing_mode)) {
        return res.status(422).json({
          detail: `Invalid routing_mode. Allowed values: ${ROUTING_MODES.join(', ')}.`,
        });
      }
      updates.push('routing_mode = ?');
      params.push(normalizeRoutingMode(req.body.routing_mode, 'intelligent'));
    }
    if (typeof req.body?.ollama_timeout_ms === 'number') {
      updates.push('ollama_timeout_ms = ?');
      params.push(Math.min(240000, Math.max(5000, Math.round(req.body.ollama_timeout_ms))));
    }
    if (typeof req.body?.cloud_fallback_enabled === 'boolean') {
      updates.push('cloud_fallback_enabled = ?');
      params.push(req.body.cloud_fallback_enabled ? 1 : 0);
    }
    if (typeof req.body?.local_fallback_enabled === 'boolean') {
      updates.push('local_fallback_enabled = ?');
      params.push(req.body.local_fallback_enabled ? 1 : 0);
    }
    if (typeof req.body?.report_email === 'string') {
      updates.push('report_email = ?');
      params.push(req.body.report_email.trim().slice(0, 200));
    }
    if (typeof req.body?.daily_report_enabled === 'boolean') {
      updates.push('daily_report_enabled = ?');
      params.push(req.body.daily_report_enabled ? 1 : 0);
    }
    if (typeof req.body?.emergency_stop === 'boolean') {
      updates.push('emergency_stop = ?');
      params.push(req.body.emergency_stop ? 1 : 0);
      setSchedulerPaused(req.body.emergency_stop);
    }
    if (typeof req.body?.timezone === 'string') {
      const cleanTz = req.body.timezone.trim();
      if (!isValidIanaTimeZone(cleanTz)) {
        return res.status(422).json({ detail: 'Invalid IANA timezone identifier.' });
      }
      updates.push('timezone = ?');
      params.push(cleanTz.slice(0, 80));
    }
    if (typeof req.body?.meta_fb_app_id === 'string') {
      const cleanAppId = req.body.meta_fb_app_id.trim();
      if (cleanAppId && !/^\d{6,30}$/.test(cleanAppId)) {
        return res.status(422).json({ detail: 'Facebook App ID must be numeric (6-30 digits).' });
      }
      updates.push('meta_fb_app_id = ?');
      params.push(cleanAppId);
    }
    if (typeof req.body?.meta_fb_config_id === 'string') {
      const cleanConfigId = req.body.meta_fb_config_id.trim();
      if (cleanConfigId && !/^\d{6,30}$/.test(cleanConfigId)) {
        return res.status(422).json({ detail: 'Facebook Login Configuration ID must be numeric (6-30 digits).' });
      }
      updates.push('meta_fb_config_id = ?');
      params.push(cleanConfigId);
    }
    if (req.body?.active_training_profile_id === null || req.body?.active_training_profile_id === '') {
      updates.push('active_training_profile_id = NULL');
    } else if (req.body?.active_training_profile_id !== undefined) {
      const pid = Number(req.body.active_training_profile_id);
      if (!Number.isInteger(pid) || pid <= 0) {
        return res.status(422).json({ detail: 'Invalid active_training_profile_id.' });
      }
      const ownsProfile = db.prepare('SELECT id FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').get(pid, uid);
      if (!ownsProfile) {
        return res.status(404).json({ detail: 'AI training profile not found' });
      }
      updates.push('active_training_profile_id = ?');
      params.push(pid);
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      params.push(nowIso(), uid);
      db.prepare(`UPDATE user_settings SET ${updates.join(', ')} WHERE owner_uid = ?`).run(...params);
    }
    const updatedSettings = getOrInitUserSettings(db, uid);
    if (req.body?.automation_enabled === true) {
      void processNextPendingJob(db);
      options?.onAutomationWakeup?.();
    }
    res.json(updatedSettings);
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
    if (req.body?.automation_mode === 'auto' || req.body?.automation_mode === 'manual') {
      updates.push('automation_mode = ?');
      params.push(req.body.automation_mode);
    }
    if (typeof req.body?.agent_goal === 'string') {
      updates.push('agent_goal = ?');
      params.push(req.body.agent_goal.trim().slice(0, 400));
    }
    if (req.body?.publishing_mode !== undefined) {
      const requestedMode = String(req.body.publishing_mode);
      if (requestedMode !== 'review' && requestedMode !== 'full_auto') {
        return res.status(422).json({ detail: 'publishing_mode must be review or full_auto.' });
      }
      if (requestedMode === 'full_auto') {
        if (req.body?.confirm_full_auto !== true) {
          return res.status(400).json({
            detail: 'Enabling Full Auto publishing requires explicit confirmation (confirm_full_auto: true).',
          });
        }
        updates.push('publishing_mode = ?', 'approval_required = ?', 'agent_auto_approve = ?');
        params.push('full_auto', 0, 1);
      } else {
        updates.push('publishing_mode = ?', 'approval_required = ?', 'agent_auto_approve = ?');
        params.push('review', 1, 0);
      }
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      params.push(nowIso(), channelId, uid);
      db.prepare(`UPDATE channels SET ${updates.join(', ')} WHERE id = ? AND owner_uid = ?`).run(...params);
    }
    if (req.body?.agent_enabled === true || req.body?.automation_mode === 'auto') {
      options?.onAutomationWakeup?.();
    }
    const updated = db.prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid) as Record<string, unknown>;
    res.json({
      ...updated,
      agent_enabled: Boolean(updated.agent_enabled),
      agent_auto_approve: Boolean(updated.agent_auto_approve),
      approval_required: Boolean(updated.approval_required),
      publishing_mode: String(updated.publishing_mode || 'review'),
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
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished && !res.writableEnded) ac.abort();
    });
    try {
      const result = await converseWithChannelAgent(db, uid, {
        channelId,
        message,
        speakReply: Boolean(req.body?.speak_reply),
        allowLivePublish: Boolean(req.body?.allow_live_publish),
        allowAutoApprove: typeof req.body?.allow_auto_approve === 'boolean' ? req.body.allow_auto_approve : undefined,
        ttsVoice: typeof req.body?.tts_voice === 'string' ? req.body.tts_voice : undefined,
        fetchFn,
        signal: ac.signal,
      });
      void processNextPendingJob(db);
      res.status(200).json(result);
    } catch (err) {
      if (ac.signal.aborted || (err as { name?: string })?.name === 'AbortError') {
        if (!res.headersSent) {
          return res.status(499).json({ detail: 'Generation stopped by user.', aborted: true });
        }
        return;
      }
      if (err instanceof ProviderError) {
        return res.status(err.status).json({ detail: err.message, code: err.code });
      }
      const status = (err as { status?: number })?.status || 500;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  app.post('/api/agent/chat/stream', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.body?.channel_id);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      return res.status(422).json({ detail: 'channel_id is required' });
    }
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message) {
      return res.status(422).json({ detail: 'Message is required' });
    }

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const ac = new AbortController();
    const writeLine = (obj: Record<string, unknown>) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`${JSON.stringify(obj)}\n`);
      }
    };
    res.on('close', () => {
      if (!res.writableFinished && !res.writableEnded) ac.abort();
    });

    try {
      const result = await converseWithChannelAgent(db, uid, {
        channelId,
        message,
        speakReply: Boolean(req.body?.speak_reply),
        allowLivePublish: Boolean(req.body?.allow_live_publish),
        allowAutoApprove: typeof req.body?.allow_auto_approve === 'boolean' ? req.body.allow_auto_approve : undefined,
        ttsVoice: typeof req.body?.tts_voice === 'string' ? req.body.tts_voice : undefined,
        fetchFn,
        signal: ac.signal,
        onEvent: (ev) => {
          if (!ac.signal.aborted) {
            writeLine(ev as unknown as Record<string, unknown>);
          }
        },
      });
      void processNextPendingJob(db);
      writeLine({ type: 'done', payload: result });
      if (!res.writableEnded) res.end();
    } catch (err) {
      if (ac.signal.aborted || (err as { name?: string })?.name === 'AbortError') {
        writeLine({ type: 'aborted', message: 'Generation stopped by user.' });
        if (!res.writableEnded) res.end();
        return;
      }
      const detail = err instanceof ProviderError ? err.message : redactSecrets(err);
      writeLine({ type: 'error', detail });
      if (!res.writableEnded) res.end();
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
      external_id: r.external_id ? String(r.external_id) : null,
      niche_name: String(r.niche_name || 'Other'),
      language: String(r.language || 'English'),
      audience: String(r.audience || ''),
      style: String(r.style || r.content_kind || 'Educational Explainer'),
      content_kind: String(r.content_kind || r.style || 'Educational Explainer'),
      content_format: String(r.content_format || 'short'),
      default_privacy_status: String(r.default_privacy_status || 'private'),
      execution_preference: String(r.execution_preference || 'cloud'),
      content_brief: String(r.content_brief || ''),
      preferred_feed_url: String(r.preferred_feed_url || ''),
      tone: String(r.tone || 'Clear and informative'),
      duration_seconds: Number(r.duration_seconds || 35),
      voice: String(r.voice || ''),
      subtitle_style: String(r.subtitle_style || 'Bold'),
      posts_per_day: Number(r.posts_per_day || 1),
      preferred_times_json: String(r.preferred_times_json || '["12:30"]'),
      publish_window_start: String(r.publish_window_start || '08:00'),
      publish_window_end: String(r.publish_window_end || '22:00'),
      timezone: normalizeTimezone(String(r.timezone || config.timezone), config.timezone),
      schedule_timer_time: String(r.schedule_timer_time || ''),
      automation_mode: String(r.automation_mode || 'manual'),
      approval_required: Boolean(r.approval_required ?? 1),
      agent_enabled: Boolean(r.agent_enabled),
      agent_goal: String(r.agent_goal || ''),
      agent_auto_approve: Boolean(r.agent_auto_approve),
      training_profile_id: r.training_profile_id ?? null,
      series_memory_json: String(r.series_memory_json || '{}'),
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
           LIMIT 500`,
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
      published_at: r.published_at ? String(r.published_at) : null,
      verified: Boolean(r.verified),
      review_status: String(r.review_status || 'pending'),
      summary: String(r.summary || ''),
      fetched_at: String(r.fetched_at),
      reviewed_at: r.reviewed_at ? String(r.reviewed_at) : null,
    }));

    const drafts = (
      db
        .prepare(
          `SELECT cp.*, COALESCE(c.cloud_id, '') AS channel_cloud_id
           FROM content_projects cp
           JOIN channels c ON c.id = cp.channel_id
           WHERE cp.owner_uid = ?
           ORDER BY cp.created_at ASC
           LIMIT 500`,
        )
        .all(uid) as Array<Record<string, unknown>>
    ).map((r) => ({
      cloud_id: String(r.cloud_id),
      channel_cloud_id: String(r.channel_cloud_id),
      title: String(r.title || 'Untitled Draft'),
      hook: String(r.hook || ''),
      topic: String(r.topic || 'General'),
      language: String(r.language || 'English'),
      content_format: String(r.content_format || 'short'),
      aspect_ratio: String(r.aspect_ratio || '9:16'),
      duration_seconds: Number(r.duration_seconds || 35),
      tone: String(r.tone || 'Educational'),
      script: String(r.script || ''),
      description: String(r.description || ''),
      hashtags: JSON.parse(String(r.hashtags_json || '[]')) as string[],
      scenes_json: String(r.scenes_json || '[]'),
      chapters_json: String(r.chapters_json || '[]'),
      claims_to_check_json: String(r.claims_to_check_json || '[]'),
      source_urls_json: String(r.source_urls_json || '[]'),
      sourced_facts_json: String(r.sourced_facts_json || '[]'),
      creative_suggestions_json: String(r.creative_suggestions_json || '[]'),
      series_id: String(r.series_id || ''),
      episode_number: Number(r.episode_number || 0),
      quality_checked: Boolean(r.quality_checked),
      quality_issues_json: String(r.quality_issues_json || '[]'),
      privacy_status: String(r.privacy_status || 'private'),
      presenter_mode: String(r.presenter_mode || 'auto'),
      training_profile_id: r.training_profile_id ?? null,
      subtitle_style: String(r.subtitle_style || 'Bold'),
      caption_text: String(r.caption_text || ''),
      approval_status: String(r.approval_status || 'pending_review'),
      approved_at: r.approved_at ? String(r.approved_at) : null,
      status: String(r.status || 'draft'),
      staged_video_url: String(r.staged_video_url || ''),
      staged_storage_path: String(r.staged_storage_path || ''),
      batch_id: String(r.batch_id || ''),
      wave_index: Number(r.wave_index || 0),
      auto_render: Boolean(r.auto_render),
      include_narration: Boolean(r.include_narration),
      auto_publish: Boolean(r.auto_publish),
      generate_at: r.generate_at ? String(r.generate_at) : null,
      scheduled_publish_at: r.scheduled_publish_at ? String(r.scheduled_publish_at) : null,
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
           LIMIT 500`,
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
        scheduled_publish_at: r.scheduled_publish_at ? String(r.scheduled_publish_at) : null,
        published_at: String(r.published_at),
      }));

    const payload = {
      schema_version: 2,
      exported_at: nowIso(),
      settings: {
        simulation_mode: Boolean(userSettings.simulation_mode),
        automation_enabled: Boolean(userSettings.automation_enabled),
        free_tier_only: Boolean(userSettings.free_tier_only),
        llm_provider: userSettings.llm_provider,
        gemini_model: userSettings.gemini_model,
        ollama_url: userSettings.ollama_url,
        ollama_model: userSettings.ollama_model,
        routing_mode: normalizeRoutingMode(userSettings.routing_mode, 'intelligent'),
        ollama_timeout_ms: Number(userSettings.ollama_timeout_ms || 45000),
        cloud_fallback_enabled: Boolean(userSettings.cloud_fallback_enabled ?? 1),
        local_fallback_enabled: Boolean(userSettings.local_fallback_enabled ?? 1),
        tts_provider: userSettings.tts_provider,
        tts_voice: userSettings.tts_voice || 'Kore',
        tts_effect: userSettings.tts_effect || 'studio',
        presenter_mode: userSettings.presenter_mode || 'auto',
        active_training_profile_id: userSettings.active_training_profile_id ?? null,
        report_email: userSettings.report_email || '',
        daily_report_enabled: Boolean(userSettings.daily_report_enabled ?? 1),
        emergency_stop: Boolean(userSettings.emergency_stop ?? 0),
        meta_fb_app_id: userSettings.meta_fb_app_id || '',
        meta_fb_config_id: userSettings.meta_fb_config_id || '',
        timezone: normalizeTimezone(userSettings.timezone, config.timezone),
        updated_at: userSettings.updated_at,
      },
      channels,
      trends,
      drafts,
      published,
    };
    const checksumSha256 = crypto
      .createHash('sha256')
      .update(JSON.stringify({ settings: payload.settings, channels, trends, drafts, published }))
      .digest('hex');

    res.json({
      ...payload,
      checksum_sha256: checksumSha256,
    });
  });

  // --- Reset All Creations / Wipe Current Videos & Scripts ---
  const executeWorkspaceWipe = async (uid: string, includeChannels: boolean) => {
    const now = nowIso();
    getOrInitUserSettings(db, uid);

    // Cancel any active in-flight render or publish processes owned by this user
    const activeJobs = db
      .prepare("SELECT id FROM publishing_jobs WHERE owner_uid = ? AND status IN ('pending', 'running', 'scheduled')")
      .all(uid) as Array<{ id: number }>;
    for (const j of activeJobs) {
      cancelRenderJobProcess(j.id);
    }

    if (includeChannels) {
      const connectedChannels = db
        .prepare('SELECT channel_id FROM platform_accounts WHERE owner_uid = ? AND connected = 1')
        .all(uid) as Array<{ channel_id: number }>;
      for (const row of connectedChannels) {
        await disconnectChannelAccount(db, uid, row.channel_id).catch(() => {});
      }
    }

    const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, '_');
    const userAssetDir = resolveSafePath(ASSETS_DIR, path.join(ASSETS_DIR, safeUid));
    const userExportDir = resolveSafePath(EXPORTS_DIR, path.join(EXPORTS_DIR, safeUid));
    fs.rmSync(userAssetDir, { recursive: true, force: true });
    fs.rmSync(userExportDir, { recursive: true, force: true });

    let deletedDrafts = 0;
    let deletedChannels = 0;
    let deletedTrends = 0;
    let deletedPublished = 0;
    let deletedJobs = 0;

    const purgeFlag = includeChannels ? 1 : 2;
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM analytics_snapshots WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM agent_messages WHERE owner_uid = ?').run(uid);
      db.prepare('DELETE FROM agent_runs WHERE owner_uid = ?').run(uid);
      deletedPublished = db.prepare('DELETE FROM published_posts WHERE owner_uid = ?').run(uid).changes;
      deletedJobs = db.prepare('DELETE FROM publishing_jobs WHERE owner_uid = ?').run(uid).changes;
      db.prepare('DELETE FROM media_assets WHERE owner_uid = ?').run(uid);
      deletedDrafts = db.prepare('DELETE FROM content_projects WHERE owner_uid = ?').run(uid).changes;
      deletedTrends = db.prepare('DELETE FROM trends WHERE owner_uid = ?').run(uid).changes;
      if (includeChannels) {
        db.prepare('DELETE FROM platform_accounts WHERE owner_uid = ?').run(uid);
        db.prepare('DELETE FROM oauth_nonces WHERE owner_uid = ?').run(uid);
        deletedChannels = db.prepare('DELETE FROM channels WHERE owner_uid = ?').run(uid).changes;
        db.prepare('DELETE FROM niches WHERE owner_uid = ?').run(uid);
      }
      db.prepare('UPDATE user_settings SET cloud_purge_pending = ?, updated_at = ? WHERE owner_uid = ?').run(
        purgeFlag,
        now,
        uid,
      );
    });
    tx();

    addOwnerLog(
      db,
      uid,
      'workspace',
      includeChannels
        ? `Workspace reset for fresh channel build (${deletedDrafts} draft(s), ${deletedChannels} channel(s), ${deletedTrends} trend(s) removed).`
        : `Wiped all current video renders & scripts (${deletedDrafts} draft(s), ${deletedJobs} job(s), ${deletedTrends} trend(s) removed; channels kept).`,
    );

    return {
      reset: true,
      include_channels: includeChannels,
      deleted_drafts: deletedDrafts,
      deleted_jobs: deletedJobs,
      deleted_channels: deletedChannels,
      deleted_trends: deletedTrends,
      deleted_published: deletedPublished,
      cloud_purge_pending: true,
      cloud_purge_mode: includeChannels ? 'all' : 'videos_only',
    };
  };

  app.post('/api/workspace/reset', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const includeChannels = req.body?.include_channels !== false;
    const summary = await executeWorkspaceWipe(uid, includeChannels);
    res.json(summary);
  });

  app.post('/api/workspace/wipe-videos', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const summary = await executeWorkspaceWipe(uid, false);
    res.json(summary);
  });

  app.post('/api/workspace/confirm-cloud-reset', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    getOrInitUserSettings(db, uid);
    db.prepare('UPDATE user_settings SET cloud_purge_pending = 0, updated_at = ? WHERE owner_uid = ?').run(
      nowIso(),
      uid,
    );
    res.json({ cleared: true });
  });

  app.post('/api/workspace/restore', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const now = nowIso();
    const idRe = /^[a-zA-Z0-9_-]{1,128}$/;

    const preSettings = getOrInitUserSettings(db, uid);
    if (preSettings.cloud_purge_pending >= 1) {
      return res.json({
        restored_channels: 0,
        restored_trends: 0,
        restored_drafts: 0,
        restored_published: 0,
        settings_restored: false,
        skipped_pending_reset: true,
      });
    }

    const bodySettings =
      req.body?.settings && typeof req.body.settings === 'object' ? (req.body.settings as Record<string, unknown>) : null;
    const cloudChannels = Array.isArray(req.body?.channels) ? req.body.channels.slice(0, 200) : [];
    const cloudTrends = Array.isArray(req.body?.trends) ? req.body.trends.slice(0, 500) : [];
    const cloudDrafts = Array.isArray(req.body?.drafts) ? req.body.drafts.slice(0, 500) : [];
    const cloudPublished = Array.isArray(req.body?.published) ? req.body.published.slice(0, 500) : [];

    let restoredChannels = 0;
    let restoredTrends = 0;
    let restoredDrafts = 0;
    let restoredPublished = 0;
    let settingsRestored = false;
    const validationErrors: string[] = [];

    const pick = (obj: Record<string, unknown>, camel: string, snake: string): unknown =>
      obj[camel] !== undefined ? obj[camel] : obj[snake];
    const safeJsonText = (raw: unknown, fallback: string): string => {
      if (typeof raw === 'string') {
        try {
          JSON.parse(raw);
          return raw;
        } catch {
          return fallback;
        }
      }
      if (raw !== undefined && raw !== null) {
        try {
          return JSON.stringify(raw);
        } catch {
          return fallback;
        }
      }
      return fallback;
    };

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

      // Restore user settings when container is fresh, force flag set, or cloud timestamp is newer
      const cloudSettingsUpdatedAt = String(pick(bodySettings || {}, 'updatedAt', 'updated_at') || '');
      const shouldRestoreSettings =
        Boolean(bodySettings) &&
        (req.body?.force_settings === true ||
          (localChannelCount === 0 && localDraftCount === 0) ||
          (cloudSettingsUpdatedAt && cloudSettingsUpdatedAt > localSettings.updated_at));

      if (shouldRestoreSettings && bodySettings) {
        let safeOllamaUrl = localSettings.ollama_url;
        const rawOllamaUrl = pick(bodySettings, 'ollamaUrl', 'ollama_url');
        if (typeof rawOllamaUrl === 'string') {
          try {
            safeOllamaUrl = validateOllamaUrl(rawOllamaUrl).slice(0, 300);
          } catch {
            validationErrors.push('Ignored invalid ollama_url in settings restore.');
          }
        }
        const rawLlmProvider = pick(bodySettings, 'llmProvider', 'llm_provider');
        const llmProvider = rawLlmProvider === 'ollama' ? 'ollama' : 'gemini';
        const rawTtsProvider = pick(bodySettings, 'ttsProvider', 'tts_provider');
        const ttsProvider =
          rawTtsProvider === 'gemini' || rawTtsProvider === 'elevenlabs'
            ? rawTtsProvider
            : 'none';
        const rawTtsVoice = String(pick(bodySettings, 'ttsVoice', 'tts_voice') || '');
        const ttsVoice = VALID_GEMINI_TTS_VOICES.includes(rawTtsVoice as (typeof VALID_GEMINI_TTS_VOICES)[number])
          ? rawTtsVoice
          : localSettings.tts_voice || 'Kore';
        const rawTtsEffect = String(pick(bodySettings, 'ttsEffect', 'tts_effect') || '');
        const ttsEffect = VALID_TTS_EFFECTS.includes(rawTtsEffect as (typeof VALID_TTS_EFFECTS)[number])
          ? rawTtsEffect
          : localSettings.tts_effect || 'studio';
        const rawPresenter = String(pick(bodySettings, 'presenterMode', 'presenter_mode') || '');
        const presenterMode = ['auto', 'character_only', 'photo_first'].includes(rawPresenter)
          ? rawPresenter
          : localSettings.presenter_mode || 'auto';
        const rawRoutingMode = pick(bodySettings, 'routingMode', 'routing_mode');
        const routingMode = rawRoutingMode !== undefined
          ? normalizeRoutingMode(rawRoutingMode, normalizeRoutingMode(localSettings.routing_mode, 'intelligent'))
          : normalizeRoutingMode(localSettings.routing_mode, 'intelligent');
        const rawTimeout = Number(pick(bodySettings, 'ollamaTimeoutMs', 'ollama_timeout_ms'));
        const ollamaTimeoutMs = Number.isFinite(rawTimeout)
          ? Math.min(240000, Math.max(5000, Math.round(rawTimeout)))
          : Number(localSettings.ollama_timeout_ms || 45000);
        const rawSim = pick(bodySettings, 'simulationMode', 'simulation_mode');
        const rawAuto = pick(bodySettings, 'automationEnabled', 'automation_enabled');
        const rawFree = pick(bodySettings, 'freeTierOnly', 'free_tier_only');
        const rawCloudFb = pick(bodySettings, 'cloudFallbackEnabled', 'cloud_fallback_enabled');
        const rawLocalFb = pick(bodySettings, 'localFallbackEnabled', 'local_fallback_enabled');
        const rawDailyRep = pick(bodySettings, 'dailyReportEnabled', 'daily_report_enabled');
        const rawEmgStop = pick(bodySettings, 'emergencyStop', 'emergency_stop');
        const rawTz = String(pick(bodySettings, 'timezone', 'timezone') || '').trim();
        const timezone = rawTz && isValidIanaTimeZone(rawTz) ? rawTz.slice(0, 80) : normalizeTimezone(localSettings.timezone, config.timezone);
        const rawFbAppId = String(pick(bodySettings, 'metaFbAppId', 'meta_fb_app_id') ?? localSettings.meta_fb_app_id ?? '').trim();
        const safeFbAppId = /^\d{6,30}$/.test(rawFbAppId) ? rawFbAppId : rawFbAppId === '' ? '' : String(localSettings.meta_fb_app_id || '');
        const rawFbCfgId = String(pick(bodySettings, 'metaFbConfigId', 'meta_fb_config_id') ?? localSettings.meta_fb_config_id ?? '').trim();
        const safeFbCfgId = /^\d{6,30}$/.test(rawFbCfgId) ? rawFbCfgId : rawFbCfgId === '' ? '' : String(localSettings.meta_fb_config_id || '');
        const rawProfileId = pick(bodySettings, 'activeTrainingProfileId', 'active_training_profile_id');
        let activeProfileId: number | null = localSettings.active_training_profile_id ?? null;
        if (rawProfileId === null || rawProfileId === '') {
          activeProfileId = null;
        } else if (rawProfileId !== undefined) {
          const parsedPid = Number(rawProfileId);
          if (Number.isInteger(parsedPid) && parsedPid > 0) {
            const exists = db.prepare('SELECT id FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').get(parsedPid, uid);
            activeProfileId = exists ? parsedPid : null;
          }
        }

        db.prepare(
          `UPDATE user_settings
           SET simulation_mode = ?, automation_enabled = ?, free_tier_only = ?,
               llm_provider = ?, gemini_model = ?, ollama_url = ?, ollama_model = ?,
               routing_mode = ?, ollama_timeout_ms = ?, cloud_fallback_enabled = ?, local_fallback_enabled = ?,
               tts_provider = ?, tts_voice = ?, tts_effect = ?, presenter_mode = ?,
               active_training_profile_id = ?, report_email = ?, daily_report_enabled = ?,
               emergency_stop = ?, meta_fb_app_id = ?, meta_fb_config_id = ?, timezone = ?, updated_at = ?
           WHERE owner_uid = ?`,
        ).run(
          typeof rawSim === 'boolean' ? (rawSim ? 1 : 0) : localSettings.simulation_mode,
          typeof rawAuto === 'boolean' ? (rawAuto ? 1 : 0) : localSettings.automation_enabled,
          typeof rawFree === 'boolean' ? (rawFree ? 1 : 0) : localSettings.free_tier_only,
          llmProvider,
          String(pick(bodySettings, 'geminiModel', 'gemini_model') ?? localSettings.gemini_model).slice(0, 120),
          safeOllamaUrl,
          String(pick(bodySettings, 'ollamaModel', 'ollama_model') ?? localSettings.ollama_model).slice(0, 120),
          routingMode,
          ollamaTimeoutMs,
          typeof rawCloudFb === 'boolean' ? (rawCloudFb ? 1 : 0) : (localSettings.cloud_fallback_enabled ?? 1),
          typeof rawLocalFb === 'boolean' ? (rawLocalFb ? 1 : 0) : (localSettings.local_fallback_enabled ?? 1),
          ttsProvider,
          ttsVoice,
          ttsEffect,
          presenterMode,
          activeProfileId,
          String(pick(bodySettings, 'reportEmail', 'report_email') ?? localSettings.report_email ?? '').trim().slice(0, 200),
          typeof rawDailyRep === 'boolean' ? (rawDailyRep ? 1 : 0) : (localSettings.daily_report_enabled ?? 1),
          typeof rawEmgStop === 'boolean' ? (rawEmgStop ? 1 : 0) : (localSettings.emergency_stop ?? 0),
          safeFbAppId,
          safeFbCfgId,
          timezone,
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
        if (!idRe.test(cloudId) || !name || !platform) {
          validationErrors.push(`Skipped invalid channel record (${cloudId || 'missing_id'}).`);
          continue;
        }

        const existingLocalId = channelMap.get(cloudId);
        if (existingLocalId) continue;

        const nicheId = resolveOrCreateNicheId(pick(c, 'nicheName', 'niche_name'));
        const contentKind = String(pick(c, 'contentKind', 'content_kind') ?? 'Educational Explainer').slice(0, 80);
        const style = String(c.style || contentKind).slice(0, 80);
        const rawFormat = String(pick(c, 'contentFormat', 'content_format') || 'short');
        const contentFormat = ['short', 'long_video', 'storyteller'].includes(rawFormat) ? rawFormat : 'short';
        const rawPriv = String(pick(c, 'defaultPrivacyStatus', 'default_privacy_status') || 'private');
        const defaultPrivacy = ['public', 'unlisted', 'private'].includes(rawPriv) ? rawPriv : 'private';
        const rawExecPref = String(pick(c, 'executionPreference', 'execution_preference') || 'cloud');
        const executionPreference = ['auto', 'cloud', 'local_worker'].includes(rawExecPref) ? rawExecPref : 'cloud';
        const rawApprovalReq = pick(c, 'approvalRequired', 'approval_required');
        const approvalRequired = typeof rawApprovalReq === 'boolean' ? (rawApprovalReq ? 1 : 0) : 1;
        const rawTimer = String(pick(c, 'scheduleTimerTime', 'schedule_timer_time') || '').trim();
        const safeTimer = /^([01]\d|2[0-3]):[0-5]\d$/.test(rawTimer) ? rawTimer : '';
        const rawChTz = String(c.timezone || config.timezone).trim();
        const chTz = isValidIanaTimeZone(rawChTz) ? rawChTz.slice(0, 80) : config.timezone;
        const createdAt = String(pick(c, 'createdAt', 'created_at') || now);
        const updatedAt = String(pick(c, 'updatedAt', 'updated_at') || createdAt);
        const rawChPid = pick(c, 'trainingProfileId', 'training_profile_id');
        let chTrainingProfileId: number | null = null;
        if (rawChPid !== null && rawChPid !== undefined && rawChPid !== '') {
          const parsedPid = Number(rawChPid);
          if (Number.isInteger(parsedPid) && parsedPid > 0) {
            const exists = db.prepare('SELECT id FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').get(parsedPid, uid);
            chTrainingProfileId = exists ? parsedPid : null;
          }
        }

        const ins = db
          .prepare(
            `INSERT INTO channels (
               owner_uid, cloud_id, name, platform, external_id, niche_id, language, audience, style, tone,
               content_kind, content_format, default_privacy_status, execution_preference,
               content_brief, preferred_feed_url, duration_seconds, voice, subtitle_style, posts_per_day,
               preferred_times_json, publish_window_start, publish_window_end, timezone, schedule_timer_time,
               automation_mode, agent_enabled, agent_goal, agent_auto_approve,
               training_profile_id, series_memory_json, approval_required, active, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            uid,
            cloudId,
            name,
            platform,
            pick(c, 'externalId', 'external_id') ? String(pick(c, 'externalId', 'external_id')).slice(0, 128) : null,
            nicheId,
            String(c.language || 'English').slice(0, 40),
            String(c.audience || '').slice(0, 200),
            style,
            String(c.tone || 'Clear and informative').slice(0, 80),
            contentKind,
            contentFormat,
            defaultPrivacy,
            executionPreference,
            String(pick(c, 'contentBrief', 'content_brief') ?? '').slice(0, 300),
            String(pick(c, 'preferredFeedUrl', 'preferred_feed_url') ?? '').slice(0, 300),
            Math.min(7200, Math.max(10, Math.round(Number(pick(c, 'durationSeconds', 'duration_seconds')) || 35))),
            String(c.voice || '').slice(0, 80),
            ['Bold', 'Minimal', 'High Contrast', 'None'].includes(String(pick(c, 'subtitleStyle', 'subtitle_style')))
              ? String(pick(c, 'subtitleStyle', 'subtitle_style'))
              : 'Bold',
            Math.min(20, Math.max(1, Math.round(Number(pick(c, 'postsPerDay', 'posts_per_day')) || 1))),
            safeJsonText(pick(c, 'preferredTimesJson', 'preferred_times_json'), '["12:30"]'),
            String(pick(c, 'publishWindowStart', 'publish_window_start') ?? '08:00').slice(0, 5),
            String(pick(c, 'publishWindowEnd', 'publish_window_end') ?? '22:00').slice(0, 5),
            chTz,
            safeTimer,
            pick(c, 'automationMode', 'automation_mode') === 'auto' ? 'auto' : 'manual',
            pick(c, 'agentEnabled', 'agent_enabled') ? 1 : 0,
            String(pick(c, 'agentGoal', 'agent_goal') ?? '').slice(0, 400),
            pick(c, 'agentAutoApprove', 'agent_auto_approve') ? 1 : 0,
            chTrainingProfileId,
            safeJsonText(pick(c, 'seriesMemoryJson', 'series_memory_json'), '{}'),
            approvalRequired,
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
        const sourceTitle = String(pick(t, 'sourceTitle', 'source_title') ?? '').trim().slice(0, 300);
        const sourceUrl = String(pick(t, 'sourceUrl', 'source_url') ?? '').trim().slice(0, 500);
        const topic = String(t.topic || '').trim().slice(0, 300);
        if (!idRe.test(cloudId) || !sourceTitle || !sourceUrl || !topic) {
          validationErrors.push(`Skipped invalid trend record (${cloudId || 'missing_id'}).`);
          continue;
        }
        if (existingTrendIds.has(cloudId)) continue;

        const nicheId = resolveOrCreateNicheId(pick(t, 'nicheName', 'niche_name'));
        const chCloudId = String(pick(t, 'channelId', 'channel_cloud_id') ?? '').trim();
        const localChannelId = chCloudId ? channelMap.get(chCloudId) || null : null;
        const rawReview = String(pick(t, 'reviewStatus', 'review_status') || 'pending');
        const reviewStatus = ['pending', 'approved', 'rejected'].includes(rawReview) ? rawReview : 'pending';
        const fetchedAt = String(pick(t, 'fetchedAt', 'fetched_at') || t.createdAt || now);
        const rawReviewedAt = pick(t, 'reviewedAt', 'reviewed_at');
        const reviewedAt = rawReviewedAt ? String(rawReviewedAt).slice(0, 64) : (reviewStatus !== 'pending' ? String(t.updatedAt || fetchedAt) : null);
        const rawPubAt = pick(t, 'publishedAt', 'published_at');

        db.prepare(
          `INSERT INTO trends (
             owner_uid, cloud_id, niche_id, channel_id, topic, source_title, source_url, publisher,
             published_at, fetched_at, verified, review_status, reviewed_at, summary
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(owner_uid, niche_id, source_url) DO UPDATE SET
             cloud_id = COALESCE(trends.cloud_id, excluded.cloud_id),
             review_status = excluded.review_status,
             reviewed_at = COALESCE(excluded.reviewed_at, trends.reviewed_at),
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
          rawPubAt ? String(rawPubAt).slice(0, 64) : null,
          fetchedAt,
          t.verified === false ? 0 : 1,
          reviewStatus,
          reviewedAt,
          String(t.summary || '').slice(0, 4000),
        );
        existingTrendIds.add(cloudId);
        restoredTrends++;
      }

      // 3. Restore Content Drafts (Full Long-Form Preservation — NO 8000-char or 180s truncation!)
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
        const chCloudId = String(pick(d, 'channelId', 'channel_cloud_id') ?? '').trim();
        const title = String(d.title || '').trim().slice(0, 300);
        const topic = String(d.topic || 'General').trim().slice(0, 300);
        if (!idRe.test(cloudId) || !title) {
          validationErrors.push(`Skipped invalid draft record (${cloudId || 'missing_id'}).`);
          continue;
        }
        if (draftMap.has(cloudId)) continue;

        const localChannelId = channelMap.get(chCloudId);
        if (!localChannelId) {
          validationErrors.push(`Skipped draft "${title}" because parent channel ${chCloudId} was missing.`);
          continue;
        }

        const stagedUrl = String(pick(d, 'stagedVideoUrl', 'staged_video_url') ?? '').slice(0, 1500);
        const rawStatus = String(d.status || 'draft');
        const restoredStatus =
          rawStatus === 'rendering' || (rawStatus === 'ready' && !stagedUrl)
            ? stagedUrl
              ? 'ready'
              : 'draft'
            : ['queued', 'draft', 'rendering', 'ready', 'published', 'failed', 'canceled'].includes(rawStatus)
              ? rawStatus
              : 'draft';
        const rawApproval = String(pick(d, 'approvalStatus', 'approval_status') || 'pending_review');
        const approvalStatus = ['pending_review', 'approved', 'rejected'].includes(rawApproval) ? rawApproval : 'pending_review';
        const hashtags = Array.isArray(d.hashtags)
          ? d.hashtags.filter((x) => typeof x === 'string').slice(0, 40)
          : [];
        const rawFmt = String(pick(d, 'contentFormat', 'content_format') || 'short');
        const contentFormat = ['short', 'long_video', 'storyteller'].includes(rawFmt) ? rawFmt : 'short';
        const rawAspect = String(pick(d, 'aspectRatio', 'aspect_ratio') || (contentFormat === 'long_video' ? '16:9' : '9:16'));
        const aspectRatio = ['9:16', '16:9', '1:1'].includes(rawAspect) ? rawAspect : '9:16';
        const rawPrivacy = String(pick(d, 'privacyStatus', 'privacy_status') || 'private');
        const privacyStatus = ['public', 'unlisted', 'private'].includes(rawPrivacy) ? rawPrivacy : 'private';
        const rawPresenter = String(pick(d, 'presenterMode', 'presenter_mode') || 'auto');
        const presenterMode = ['auto', 'character_only', 'photo_first'].includes(rawPresenter) ? rawPresenter : 'auto';
        const createdAt = String(pick(d, 'createdAt', 'created_at') || now);
        const updatedAt = String(pick(d, 'updatedAt', 'updated_at') || createdAt);
        const rawApprovedAt = pick(d, 'approvedAt', 'approved_at');
        const approvedAt = rawApprovedAt ? String(rawApprovedAt).slice(0, 64) : (approvalStatus === 'approved' ? updatedAt : null);
        const rawGenAt = pick(d, 'generateAt', 'generate_at');
        const rawSchedAt = pick(d, 'scheduledPublishAt', 'scheduled_publish_at');
        const rawDrPid = pick(d, 'trainingProfileId', 'training_profile_id');
        let drTrainingProfileId: number | null = null;
        if (rawDrPid !== null && rawDrPid !== undefined && rawDrPid !== '') {
          const parsedPid = Number(rawDrPid);
          if (Number.isInteger(parsedPid) && parsedPid > 0) {
            const exists = db.prepare('SELECT id FROM ai_training_profiles WHERE id = ? AND owner_uid = ?').get(parsedPid, uid);
            drTrainingProfileId = exists ? parsedPid : null;
          }
        }

        const ins = db
          .prepare(
            `INSERT INTO content_projects (
               owner_uid, cloud_id, channel_id, title, hook, topic, language,
               content_format, aspect_ratio, duration_seconds, tone,
               script, description, hashtags_json, scenes_json, chapters_json,
               claims_to_check_json, source_urls_json, sourced_facts_json, creative_suggestions_json,
               series_id, episode_number, quality_checked, quality_issues_json,
               privacy_status, presenter_mode, training_profile_id,
               subtitle_style, caption_text, approval_status, approved_at, status,
               staged_video_url, staged_storage_path, batch_id, wave_index,
               auto_render, include_narration, auto_publish, generate_at, scheduled_publish_at,
               provider_name, model_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            uid,
            cloudId,
            localChannelId,
            title,
            String(d.hook || '').slice(0, 1000),
            topic,
            String(d.language || 'English').slice(0, 40),
            contentFormat,
            aspectRatio,
            Math.min(7200, Math.max(5, Math.round(Number(pick(d, 'durationSeconds', 'duration_seconds')) || 35))),
            String(d.tone || 'Educational').slice(0, 80),
            String(d.script || '').slice(0, 200000),
            String(d.description || '').slice(0, 20000),
            JSON.stringify(hashtags),
            safeJsonText(pick(d, 'scenesJson', 'scenes_json'), '[]'),
            safeJsonText(pick(d, 'chaptersJson', 'chapters_json'), '[]'),
            safeJsonText(pick(d, 'claimsToCheckJson', 'claims_to_check_json'), '[]'),
            safeJsonText(pick(d, 'sourceUrlsJson', 'source_urls_json'), '[]'),
            safeJsonText(pick(d, 'sourcedFactsJson', 'sourced_facts_json'), '[]'),
            safeJsonText(pick(d, 'creativeSuggestionsJson', 'creative_suggestions_json'), '[]'),
            String(pick(d, 'seriesId', 'series_id') ?? '').slice(0, 128),
            Math.max(0, Math.min(10000, Math.round(Number(pick(d, 'episodeNumber', 'episode_number')) || 0))),
            pick(d, 'qualityChecked', 'quality_checked') ? 1 : 0,
            safeJsonText(pick(d, 'qualityIssuesJson', 'quality_issues_json'), '[]'),
            privacyStatus,
            presenterMode,
            drTrainingProfileId,
            ['Bold', 'Minimal', 'High Contrast', 'None'].includes(String(pick(d, 'subtitleStyle', 'subtitle_style')))
              ? String(pick(d, 'subtitleStyle', 'subtitle_style'))
              : 'Bold',
            String(pick(d, 'captionText', 'caption_text') ?? '').slice(0, 20000),
            approvalStatus,
            approvedAt,
            restoredStatus,
            stagedUrl || null,
            String(pick(d, 'stagedStoragePath', 'staged_storage_path') ?? '').slice(0, 500) || null,
            String(pick(d, 'batchId', 'batch_id') ?? '').slice(0, 128) || null,
            Math.max(0, Math.min(1000, Math.round(Number(pick(d, 'waveIndex', 'wave_index')) || 0))),
            pick(d, 'autoRender', 'auto_render') ? 1 : 0,
            pick(d, 'includeNarration', 'include_narration') ? 1 : 0,
            pick(d, 'autoPublish', 'auto_publish') ? 1 : 0,
            rawGenAt ? String(rawGenAt).slice(0, 64) : null,
            rawSchedAt ? String(rawSchedAt).slice(0, 64) : null,
            String(pick(d, 'providerName', 'provider_name') ?? '').slice(0, 40),
            String(pick(d, 'modelId', 'model_id') ?? '').slice(0, 120),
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
        const chCloudId = String(pick(p, 'channelId', 'channel_cloud_id') ?? '').trim();
        const drCloudId = String(pick(p, 'contentId', 'content_cloud_id') ?? '').trim();
        const platform = p.platform === 'instagram' ? 'instagram' : p.platform === 'youtube' ? 'youtube' : '';
        const platformPostId = String(pick(p, 'platformPostId', 'platform_post_id') ?? '').trim().slice(0, 200);
        if (!idRe.test(cloudId) || !platform || !platformPostId) {
          validationErrors.push(`Skipped invalid published post record (${cloudId || 'missing_id'}).`);
          continue;
        }

        const localChannelId = channelMap.get(chCloudId);
        const localContentId = draftMap.get(drCloudId);
        if (!localChannelId || !localContentId) {
          validationErrors.push(`Skipped published post ${cloudId} due to missing parent channel or draft.`);
          continue;
        }

        const rawPubSchedAt = pick(p, 'scheduledPublishAt', 'scheduled_publish_at');
        const ins = db
          .prepare(
            `INSERT OR IGNORE INTO published_posts (
               owner_uid, cloud_id, channel_id, content_id, platform, platform_post_id,
               platform_url, privacy_status, scheduled_publish_at, published_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            uid,
            cloudId,
            localChannelId,
            localContentId,
            platform,
            platformPostId,
            String(pick(p, 'platformUrl', 'platform_url') ?? '').slice(0, 500),
            String(pick(p, 'privacyStatus', 'privacy_status') ?? 'private').slice(0, 40),
            rawPubSchedAt ? String(rawPubSchedAt).slice(0, 64) : null,
            String(pick(p, 'publishedAt', 'published_at') ?? now).slice(0, 64),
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
        `Restored workspace from Cloud/Snapshot (${restoredChannels} channel(s), ${restoredDrafts} draft(s), ${restoredTrends} source(s), ${validationErrors.length} warning(s)).`,
      );
    }

    res.json({
      restored_channels: restoredChannels,
      restored_trends: restoredTrends,
      restored_drafts: restoredDrafts,
      restored_published: restoredPublished,
      settings_restored: settingsRestored,
      validation_errors: validationErrors.slice(0, 50),
      validation_error_count: validationErrors.length,
    });
  });

  // =========================================================================
  // --- Windows Local AI Worker Outbound Polling API (/v1/worker/*) --------
  // =========================================================================
  const uploadWorkerExport = multer({
    storage: multer.diskStorage({
      destination: (req: AuthedRequest, _file, cb) => {
        try {
          const worker = req.workerAuth;
          const jobId = Number(req.params.job_id);
          if (!worker) return cb(new Error('Unauthorized worker'), '');
          const job = db
            .prepare('SELECT channel_id FROM publishing_jobs WHERE id = ? AND tenant_id = ?')
            .get(jobId, worker.tenantId) as { channel_id: number } | undefined;
          if (!job) return cb(new Error('Worker job not found'), '');
          const safeUid = worker.ownerUid.replace(/[^a-zA-Z0-9_-]/g, '_');
          const dir = resolveSafePath(EXPORTS_DIR, path.join(EXPORTS_DIR, safeUid, `channel-${job.channel_id}`));
          fs.mkdirSync(dir, { recursive: true });
          cb(null, dir);
        } catch (err) {
          cb(err instanceof Error ? err : new Error('Worker upload directory error'), '');
        }
      },
      filename: (req, file, cb) => {
        const jobId = Number(req.params.job_id);
        const ext = path.extname(file.originalname || '').toLowerCase() || '.bin';
        const safeExt = ext.replace(/[^a-z0-9.]/g, '') || '.bin';
        cb(null, `worker-job-${jobId}-${Date.now()}${safeExt}`);
      },
    }),
    limits: { fileSize: 1024 * 1024 * 1024 },
  });

  app.get('/v1/worker/bundle', requireWorkerAuth, (_req: AuthedRequest, res) => {
    const workerDir = path.resolve(process.cwd(), 'windows-worker');
    if (!fs.existsSync(workerDir)) {
      return res.status(404).json({ detail: 'Worker bundle directory not found.' });
    }
    const files: Record<string, string> = {};
    for (const entry of fs.readdirSync(workerDir)) {
      if (entry.endsWith('.py') || entry === 'requirements.txt') {
        const full = path.join(workerDir, entry);
        if (fs.statSync(full).isFile()) {
          files[entry] = fs.readFileSync(full, 'utf8');
        }
      }
    }
    res.json({ files });
  });

  const extractWorkerHardware = (body: Record<string, unknown> | undefined) => {
    const raw =
      body?.hardware && typeof body.hardware === 'object'
        ? (body.hardware as Record<string, unknown>)
        : body?.telemetry && typeof body.telemetry === 'object'
          ? (body.telemetry as Record<string, unknown>)
          : undefined;
    if (!raw) return undefined;
    return {
      ...raw,
      vram_used_mb: raw.vram_used_mb ?? raw.gpu_vram_used_mb ?? null,
      vram_total_mb: raw.vram_total_mb ?? raw.gpu_vram_total_mb ?? null,
    };
  };

  app.post('/v1/worker/jobs/lease', requireWorkerAuth, (req: AuthedRequest, res) => {
    const w = req.workerAuth!;
    const body = (req.body || {}) as Record<string, unknown>;
    const telemetry = (body.telemetry && typeof body.telemetry === 'object' ? body.telemetry : {}) as Record<string, unknown>;
    const rawModels = Array.isArray(body.ollama_models)
      ? body.ollama_models
      : Array.isArray(telemetry.ollama_models)
        ? telemetry.ollama_models
        : undefined;
    const rawJobTypes = Array.isArray(body.supported_job_types)
      ? body.supported_job_types
      : Array.isArray(body.capabilities)
        ? body.capabilities
        : undefined;
    const leased = leaseNextWorkerJob(db, {
      workerId: w.deviceId,
      tenantId: w.tenantId,
      ownerUid: w.ownerUid,
      supportedJobTypes: rawJobTypes ? rawJobTypes.map(String) : undefined,
      hardware: extractWorkerHardware(body),
      ollamaModels: rawModels ? rawModels.map(String) : undefined,
      activeOllamaModel:
        typeof body.active_ollama_model === 'string'
          ? body.active_ollama_model
          : rawModels?.[0]
            ? String(rawModels[0])
            : undefined,
      leaseSeconds: typeof body.lease_seconds === 'number' ? body.lease_seconds : undefined,
    });
    res.json({ job: leased });
  });

  app.post('/v1/worker/jobs/:job_id/heartbeat', requireWorkerAuth, (req: AuthedRequest, res) => {
    const w = req.workerAuth!;
    const jobId = Number(req.params.job_id);
    const body = (req.body || {}) as Record<string, unknown>;
    const telemetry = (body.telemetry && typeof body.telemetry === 'object' ? body.telemetry : {}) as Record<string, unknown>;
    const rawModels = Array.isArray(body.ollama_models)
      ? body.ollama_models
      : Array.isArray(telemetry.ollama_models)
        ? telemetry.ollama_models
        : undefined;
    const rawLogs = Array.isArray(body.logs) ? body.logs : undefined;
    const out = heartbeatWorkerJob(db, {
      jobId,
      workerId: w.deviceId,
      tenantId: w.tenantId,
      leaseToken: String(body.lease_token || ''),
      progress: typeof body.progress === 'number' ? body.progress : undefined,
      stage: typeof body.stage === 'string' ? body.stage : undefined,
      logLine:
        typeof body.log_line === 'string'
          ? body.log_line
          : rawLogs && rawLogs.length > 0
            ? String(rawLogs[rawLogs.length - 1])
            : undefined,
      hardware: extractWorkerHardware(body),
      ollamaModels: rawModels ? rawModels.map(String) : undefined,
      activeOllamaModel:
        typeof body.active_ollama_model === 'string'
          ? body.active_ollama_model
          : rawModels?.[0]
            ? String(rawModels[0])
            : undefined,
      leaseSeconds: typeof body.lease_seconds === 'number' ? body.lease_seconds : undefined,
    });
    if (!out.ok) return res.status(out.status || 400).json({ detail: out.detail });
    res.json(out);
  });

  app.post('/v1/worker/jobs/:job_id/upload', requireWorkerAuth, (req: AuthedRequest, res) => {
    uploadWorkerExport.single('file')(req, res, (err) => {
      if (err) return res.status(400).json({ detail: err instanceof Error ? err.message : 'Upload failed' });
      const w = req.workerAuth!;
      const jobId = Number(req.params.job_id);
      const leaseToken = String(req.headers['x-lease-token'] || req.body?.lease_token || '');
      const job = db
        .prepare('SELECT id, lease_token, status, channel_id, content_id FROM publishing_jobs WHERE id = ? AND tenant_id = ?')
        .get(jobId, w.tenantId) as
        | { id: number; lease_token: string | null; status: string; channel_id: number; content_id: number | null }
        | undefined;
      if (!job || job.status !== 'running' || !leaseToken || job.lease_token !== leaseToken) {
        if (req.file?.path) fs.rmSync(req.file.path, { force: true });
        return res.status(409).json({ detail: 'Invalid lease token for worker file upload.' });
      }
      if (!req.file?.path) return res.status(400).json({ detail: 'Multipart file field "file" is required.' });
      const rawKind = String(req.body?.file_kind || req.body?.kind || 'video').toLowerCase();
      const fileType =
        rawKind === 'subtitle' || rawKind === 'subtitles_srt'
          ? 'subtitle'
          : rawKind === 'thumbnail'
            ? 'thumbnail'
            : 'video';
      if (job.content_id) {
        if (fileType === 'subtitle') {
          db.prepare('UPDATE content_projects SET subtitle_path = ?, updated_at = ? WHERE id = ?').run(
            req.file.path,
            nowIso(),
            job.content_id,
          );
        } else if (fileType === 'thumbnail') {
          db.prepare('UPDATE content_projects SET thumbnail_path = ?, updated_at = ? WHERE id = ?').run(
            req.file.path,
            nowIso(),
            job.content_id,
          );
        } else {
          db.prepare('UPDATE content_projects SET rendered_path = ?, updated_at = ? WHERE id = ?').run(
            req.file.path,
            nowIso(),
            job.content_id,
          );
        }
      }
      res.json({
        uploaded: true,
        file_kind: fileType,
        path: req.file.path,
        size_bytes: req.file.size,
      });
    });
  });

  app.post('/v1/worker/jobs/:job_id/complete', requireWorkerAuth, async (req: AuthedRequest, res) => {
    const w = req.workerAuth!;
    const jobId = Number(req.params.job_id);
    const job = db
      .prepare('SELECT content_id FROM publishing_jobs WHERE id = ? AND tenant_id = ?')
      .get(jobId, w.tenantId) as { content_id: number | null } | undefined;
    const contentRow = job?.content_id
      ? (db
          .prepare('SELECT rendered_path, subtitle_path FROM content_projects WHERE id = ?')
          .get(job.content_id) as { rendered_path: string | null; subtitle_path: string | null } | undefined)
      : undefined;

    let validatedRenderedPath: string | undefined;
    let validatedSubtitlePath: string | undefined;
    try {
      if (typeof req.body?.rendered_local_path === 'string' && req.body.rendered_local_path.trim()) {
        validatedRenderedPath = resolveConfinedStudioFile(EXPORTS_DIR, req.body.rendered_local_path, {
          expectedOwnerUid: w.ownerUid,
        });
      } else if (contentRow?.rendered_path) {
        validatedRenderedPath = contentRow.rendered_path;
      }
      if (typeof req.body?.subtitle_local_path === 'string' && req.body.subtitle_local_path.trim()) {
        validatedSubtitlePath = resolveConfinedStudioFile(EXPORTS_DIR, req.body.subtitle_local_path, {
          expectedOwnerUid: w.ownerUid,
        });
      } else if (contentRow?.subtitle_path) {
        validatedSubtitlePath = contentRow.subtitle_path;
      }
    } catch {
      return res.status(400).json({ detail: 'Invalid worker artifact path: must stay within the studio exports directory.' });
    }

    const out = completeWorkerJob(db, {
      jobId,
      workerId: w.deviceId,
      tenantId: w.tenantId,
      ownerUid: w.ownerUid,
      leaseToken: String(req.body?.lease_token || ''),
      result: (req.body?.result && typeof req.body.result === 'object' ? req.body.result : req.body) as Record<string, unknown>,
      renderedLocalPath: validatedRenderedPath,
      subtitleLocalPath: validatedSubtitlePath,
    });
    if (!out.ok) return res.status(typeof out.status === 'number' ? out.status : 400).json({ detail: out.detail });

    if (!out.idempotent && job?.content_id && (contentRow?.rendered_path || req.body?.result?.staged_video_url)) {
      await runContentQualityGate(db, w.ownerUid, job.content_id, { persist: true, notifyOnFail: true }).catch(() => null);
    }
    res.json(out);
  });

  app.post('/v1/worker/jobs/:job_id/fail', requireWorkerAuth, (req: AuthedRequest, res) => {
    const w = req.workerAuth!;
    const jobId = Number(req.params.job_id);
    const out = failWorkerJob(db, {
      jobId,
      workerId: w.deviceId,
      tenantId: w.tenantId,
      ownerUid: w.ownerUid,
      leaseToken: String(req.body?.lease_token || ''),
      errorMessage: String(req.body?.error || 'Worker task execution failed.'),
      retryable: Boolean(req.body?.retryable),
    });
    if (!out.ok) return res.status(typeof out.status === 'number' ? out.status : 400).json({ detail: out.detail });
    res.json(out);
  });

  app.get('/v1/worker/jobs/:job_id/assets/:asset_id', requireWorkerAuth, (req: AuthedRequest, res) => {
    const w = req.workerAuth!;
    const jobId = Number(req.params.job_id);
    const assetId = Number(req.params.asset_id);
    const job = db
      .prepare('SELECT id, channel_id, status FROM publishing_jobs WHERE id = ? AND tenant_id = ? AND worker_id = ?')
      .get(jobId, w.tenantId, w.deviceId) as { id: number; channel_id: number; status: string } | undefined;
    if (!job || job.status !== 'running') {
      return res.status(403).json({ detail: 'Worker does not hold an active lease on this job.' });
    }
    const asset = db
      .prepare('SELECT path, metadata_json FROM media_assets WHERE id = ? AND channel_id = ? AND owner_uid = ?')
      .get(assetId, job.channel_id, w.ownerUid) as { path: string; metadata_json: string } | undefined;
    if (!asset) return res.status(404).json({ detail: 'Authorized asset not found' });
    try {
      const safe = resolveSafePath(ASSETS_DIR, asset.path);
      if (!fs.existsSync(safe)) return res.status(404).json({ detail: 'Asset file missing on disk' });
      let downloadName = path.basename(safe);
      try {
        const meta = JSON.parse(asset.metadata_json || '{}') as { filename?: string };
        if (meta.filename && typeof meta.filename === 'string') {
          downloadName = path.basename(meta.filename);
        }
      } catch {
        // fallback to path basename
      }
      return res.download(safe, downloadName);
    } catch {
      return res.status(403).json({ detail: 'Access denied' });
    }
  });

  // =========================================================================
  // --- Worker Management, Tenant RBAC, Emergency Stop & Notifications ------
  // =========================================================================
  app.get('/api/workers', requireAuth, (req: AuthedRequest, res) => {
    res.json({ workers: listWorkerDevices(db, req.authUser!.uid) });
  });

  app.post('/api/workers/token', requireAuth, requireTenantRoleMiddleware('Channel Manager'), (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const deviceName = String(req.body?.device_name || 'Windows-RTX3060').trim().slice(0, 120) || 'Windows-RTX3060';
    const created = registerWorkerDevice(db, {
      ownerUid: uid,
      tenantId: req.tenantContext?.tenantId,
      deviceName,
      workerUid: typeof req.body?.worker_uid === 'string' ? req.body.worker_uid : undefined,
      workerEmail: typeof req.body?.worker_email === 'string' ? req.body.worker_email : undefined,
    });
    res.status(201).json(created);
  });

  app.delete('/api/workers/:device_id', requireAuth, requireTenantRoleMiddleware('Channel Manager'), (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const deviceId = String(req.params.device_id || '');
    const info = db
      .prepare("UPDATE worker_devices SET status = 'revoked', token_hash = '', updated_at = ? WHERE id = ? AND owner_uid = ?")
      .run(nowIso(), deviceId, uid);
    if (info.changes === 0) return res.status(404).json({ detail: 'Worker device not found' });
    recordAuditLog(db, {
      tenantId: req.tenantContext?.tenantId || '',
      actorUid: uid,
      actorRole: req.tenantContext?.role,
      action: 'worker.revoke',
      resourceType: 'worker_devices',
      resourceId: deviceId,
    });
    res.json({ revoked: true, device_id: deviceId });
  });

  app.post('/api/workers/enqueue', requireAuth, requireTenantRoleMiddleware('Creator'), (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.body?.channel_id);
    const contentId = req.body?.content_id ? Number(req.body.content_id) : null;
    const jobType = ['generate_local', 'render_local', 'transcribe_local', 'embed_local', 'tts_local'].includes(
      String(req.body?.job_type),
    )
      ? (String(req.body.job_type) as 'generate_local' | 'render_local' | 'transcribe_local' | 'embed_local' | 'tts_local')
      : 'render_local';
    const channel = db.prepare('SELECT id FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid);
    if (!channel) return res.status(404).json({ detail: 'Channel not found' });
    const jobId = enqueueWorkerJob(db, {
      ownerUid: uid,
      tenantId: req.tenantContext?.tenantId,
      channelId,
      contentId,
      jobType,
      payload: req.body?.payload && typeof req.body.payload === 'object' ? (req.body.payload as Record<string, unknown>) : {},
    });
    res.status(201).json({ job_id: jobId, execution_target: 'local_worker', job_type: jobType });
  });

  app.get('/api/tenant', requireAuth, (req: AuthedRequest, res) => {
    const ctx = req.tenantContext!;
    const row = db.prepare('SELECT * FROM tenants WHERE id = ?').get(ctx.tenantId) as Record<string, unknown> | undefined;
    res.json({
      context: ctx,
      tenant: row || null,
      available_roles: TENANT_RBAC_ROLES,
    });
  });

  app.patch('/api/tenant', requireAuth, requireTenantRoleMiddleware('Tenant Admin'), (req: AuthedRequest, res) => {
    const ctx = req.tenantContext!;
    const updates: string[] = [];
    const params: unknown[] = [];
    if (typeof req.body?.name === 'string' && req.body.name.trim()) {
      updates.push('name = ?');
      params.push(req.body.name.trim().slice(0, 120));
    }
    if (typeof req.body?.daily_publish_limit === 'number') {
      updates.push('daily_publish_limit = ?');
      params.push(Math.min(50, Math.max(1, Math.round(req.body.daily_publish_limit))));
    }
    if (typeof req.body?.report_email === 'string') {
      updates.push('report_email = ?');
      params.push(req.body.report_email.trim().slice(0, 200));
    }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      params.push(nowIso(), ctx.tenantId);
      db.prepare(`UPDATE tenants SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    }
    res.json(db.prepare('SELECT * FROM tenants WHERE id = ?').get(ctx.tenantId));
  });

  app.get('/api/tenant/members', requireAuth, (req: AuthedRequest, res) => {
    const ctx = req.tenantContext!;
    res.json({ tenant_id: ctx.tenantId, role: ctx.role, members: listTenantMembers(db, ctx.tenantId) });
  });

  app.post('/api/tenant/members', requireAuth, requireTenantRoleMiddleware('Tenant Admin'), (req: AuthedRequest, res) => {
    const ctx = req.tenantContext!;
    const email = String(req.body?.email || '').trim().toLowerCase();
    const role = String(req.body?.role || 'Viewer') as TenantRbacRole;
    if (!email || !EMAIL_PATTERN.test(email)) {
      return res.status(422).json({ detail: 'Valid member email address is required.' });
    }
    if (!TENANT_RBAC_ROLES.includes(role)) {
      return res.status(422).json({ detail: `Role must be one of: ${TENANT_RBAC_ROLES.join(', ')}` });
    }
    if (role === 'Super Admin' && !ctx.isSuperAdmin) {
      return res.status(403).json({ detail: 'Only a Super Admin can grant Super Admin privileges.' });
    }
    const members = addOrUpdateTenantMember(db, {
      tenantId: ctx.tenantId,
      actorUid: req.authUser!.uid,
      email,
      role,
      active: req.body?.active !== false,
    });
    res.status(201).json({ tenant_id: ctx.tenantId, members });
  });

  app.delete('/api/tenant/members/:member_uid', requireAuth, requireTenantRoleMiddleware('Tenant Admin'), (req: AuthedRequest, res) => {
    const ctx = req.tenantContext!;
    const targetUid = String(req.params.member_uid || '');
    if (targetUid === req.authUser!.uid) {
      return res.status(400).json({ detail: 'Cannot remove your own active workspace membership.' });
    }
    db.prepare('DELETE FROM tenant_members WHERE tenant_id = ? AND uid = ?').run(ctx.tenantId, targetUid);
    recordAuditLog(db, {
      tenantId: ctx.tenantId,
      actorUid: req.authUser!.uid,
      actorRole: ctx.role,
      action: 'tenant_member.remove',
      resourceType: 'tenant_members',
      resourceId: targetUid,
    });
    res.json({ deleted: true, members: listTenantMembers(db, ctx.tenantId) });
  });

  app.post('/api/emergency-stop', requireAuth, requireTenantRoleMiddleware('Channel Manager'), (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const active = req.body?.active !== false;
    const now = nowIso();
    getOrInitUserSettings(db, uid);

    db.prepare('UPDATE user_settings SET emergency_stop = ?, updated_at = ? WHERE owner_uid = ?').run(active ? 1 : 0, now, uid);
    db.prepare('UPDATE tenants SET emergency_stop = ?, updated_at = ? WHERE id = ?').run(active ? 1 : 0, now, ctx.tenantId);
    setSchedulerPaused(active);

    if (active) {
      db.prepare("UPDATE publishing_jobs SET status = 'paused_emergency', stage = 'emergency_stop', updated_at = ? WHERE owner_uid = ? AND status IN ('pending', 'scheduled')").run(
        now,
        uid,
      );
      createNotification(db, {
        ownerUid: uid,
        tenantId: ctx.tenantId,
        severity: 'critical',
        category: 'safety',
        title: 'Emergency Stop Activated',
        message: 'All automated publishing, scheduling, and autonomous channel agents are halted until you resume.',
      });
    } else {
      db.prepare("UPDATE publishing_jobs SET status = 'pending', stage = 'resumed', updated_at = ? WHERE owner_uid = ? AND status = 'paused_emergency'").run(
        now,
        uid,
      );
    }

    recordAuditLog(db, {
      tenantId: ctx.tenantId,
      actorUid: uid,
      actorRole: ctx.role,
      action: active ? 'safety.emergency_stop_on' : 'safety.emergency_stop_off',
      resourceType: 'tenants',
      resourceId: ctx.tenantId,
    });
    addOwnerLog(db, uid, 'safety', active ? 'Emergency Stop ACTIVATED across workspace.' : 'Emergency Stop CLEARED.');
    res.json({ emergency_stop: active, scheduler_paused: isSchedulerPaused() });
  });

  app.get('/api/audit-logs', requireAuth, (req: AuthedRequest, res) => {
    const ctx = req.tenantContext!;
    const rows = db
      .prepare('SELECT * FROM audit_logs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 120')
      .all(ctx.tenantId) as Array<Record<string, unknown>>;
    res.json(
      rows.map((r) => ({
        ...r,
        details: (() => {
          try {
            return JSON.parse(String(r.details_json || '{}'));
          } catch {
            return {};
          }
        })(),
      })),
    );
  });

  app.get('/api/notifications', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare('SELECT * FROM notifications WHERE owner_uid = ? ORDER BY created_at DESC LIMIT 60')
      .all(uid) as Array<Record<string, unknown>>;
    const unreadCount = rows.filter((r) => Number(r.read) === 0).length;
    res.json({
      unread_count: unreadCount,
      notifications: rows.map((r) => ({ ...r, read: Boolean(r.read) })),
    });
  });

  app.post('/api/notifications/:id/read', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    if (req.params.id === 'all') {
      db.prepare('UPDATE notifications SET read = 1 WHERE owner_uid = ?').run(uid);
      return res.json({ updated: true });
    }
    const id = Number(req.params.id);
    db.prepare('UPDATE notifications SET read = 1 WHERE id = ? AND owner_uid = ?').run(id, uid);
    res.json({ updated: true });
  });

  // =========================================================================
  // --- Video Templates, Long-Form 16:9, Storyteller Episodes & Quality -----
  // =========================================================================
  app.get('/api/templates', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare('SELECT * FROM video_templates WHERE is_system = 1 OR owner_uid = ? ORDER BY is_system DESC, id DESC')
      .all(uid) as Array<Record<string, unknown>>;
    res.json(
      rows.map((r) => ({
        ...r,
        is_system: Boolean(r.is_system),
        template_config: (() => {
          try {
            return JSON.parse(String(r.template_config_json || '{}'));
          } catch {
            return {};
          }
        })(),
      })),
    );
  });

  app.post('/api/templates', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const name = String(req.body?.name || '').trim().slice(0, 120);
    if (name.length < 2) return res.status(422).json({ detail: 'Template name is required.' });
    const contentFormat = ['short', 'long_video', 'storyteller'].includes(String(req.body?.content_format))
      ? String(req.body.content_format)
      : 'short';
    const aspectRatio = req.body?.aspect_ratio === '16:9' ? '16:9' : '9:16';
    const now = nowIso();
    const info = db
      .prepare(
        `INSERT INTO video_templates (
           tenant_id, owner_uid, name, content_format, aspect_ratio, duration_seconds,
           subtitle_style, presenter_mode, template_config_json, is_system, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        ctx.tenantId,
        uid,
        name,
        contentFormat,
        aspectRatio,
        Math.min(7200, Math.max(10, Number(req.body?.duration_seconds) || 35)),
        String(req.body?.subtitle_style || 'Bold').slice(0, 40),
        String(req.body?.presenter_mode || 'auto').slice(0, 30),
        JSON.stringify(req.body?.template_config || {}),
        now,
        now,
      );
    res.status(201).json(db.prepare('SELECT * FROM video_templates WHERE id = ?').get(info.lastInsertRowid));
  });

  app.delete('/api/templates/:id', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const id = Number(req.params.id);
    const info = db.prepare('DELETE FROM video_templates WHERE id = ? AND owner_uid = ? AND is_system = 0').run(id, uid);
    if (info.changes === 0) return res.status(404).json({ detail: 'Custom template not found' });
    res.json({ deleted: true });
  });

  app.post('/api/long-form/generate', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const channelId = Number(req.body?.channel_id);
    const topic = String(req.body?.topic || '').trim();
    if (topic.length < 3) return res.status(422).json({ detail: 'Long-form topic is required (min 3 chars).' });
    const channel = db.prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid) as
      | Record<string, unknown>
      | undefined;
    if (!channel) return res.status(404).json({ detail: 'Channel not found' });

    const niche = db.prepare('SELECT name FROM niches WHERE id = ?').get(Number(channel.niche_id)) as { name: string } | undefined;
    const settings = getOrInitUserSettings(db, uid);
    const trainingProfile = resolveEffectiveTrainingProfile(db, uid, { channelId });
    const rag = await retrieveChannelRagContext(db, {
      tenantId: ctx.tenantId,
      ownerUid: uid,
      channelId,
      query: topic,
      limit: 5,
      ollamaUrl: settings.ollama_url || config.ollamaUrl,
    }).catch(() => ({ matches: [], formattedContext: '' }));

    const durationSec = Math.min(7200, Math.max(180, Number(req.body?.duration_seconds) || 480));
    try {
      const generated = await generateLongFormVideoDraft({
        input: {
          platform: 'youtube',
          formatMode: 'long_form',
          niche: niche?.name || 'General',
          topic,
          language: String(req.body?.language || channel.language || 'English'),
          audience: String(req.body?.audience || channel.audience || ''),
          durationSeconds: durationSec,
          tone: String(req.body?.tone || channel.tone || 'Clear and insightful'),
          style: String(channel.content_kind || channel.style || 'Deep Dive Documentary'),
          trainedSystemContext: buildTrainedPromptBlock(trainingProfile) || undefined,
          ragContext: rag.formattedContext || undefined,
        },
        primaryProvider: settings.llm_provider === 'ollama' ? 'ollama' : 'gemini',
        routingMode: normalizeRoutingMode(settings.routing_mode, 'intelligent'),
        geminiModel: settings.gemini_model,
        ollamaUrl: settings.ollama_url,
        ollamaModel: settings.ollama_model,
        allowCloudFallback: Boolean(settings.cloud_fallback_enabled ?? 1),
        allowLocalFallback: Boolean(settings.local_fallback_enabled ?? 1),
        timeoutMs: Number(settings.ollama_timeout_ms || 120000),
        freeTierOnly: Boolean(settings.free_tier_only),
      });

      const now = nowIso();
      const info = db
        .prepare(
          `INSERT INTO content_projects (
             tenant_id, owner_uid, channel_id, title, hook, topic, language, duration_seconds,
             content_format, aspect_ratio, tone, script, description, hashtags_json, scenes_json,
             chapters_json, claims_to_check_json, source_urls_json, sourced_facts_json,
             creative_suggestions_json, provider_name, model_id, training_profile_id,
             presenter_mode, subtitle_style, approval_status, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'long_video', '16:9', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'photo_first', ?, 'pending_review', 'draft', ?, ?)`,
        )
        .run(
          ctx.tenantId,
          uid,
          channelId,
          generated.title,
          generated.hook,
          topic,
          String(req.body?.language || channel.language || 'English'),
          durationSec,
          String(req.body?.tone || channel.tone || 'Insightful'),
          generated.script,
          generated.description,
          JSON.stringify(generated.hashtags),
          JSON.stringify(generated.suggested_scenes),
          JSON.stringify(generated.chapters),
          JSON.stringify(generated.claims_to_check),
          JSON.stringify(generated.cited_source_urls),
          JSON.stringify(generated.sourced_facts),
          JSON.stringify(generated.creative_suggestions),
          generated.provider,
          generated.model,
          trainingProfile?.id ?? null,
          String(channel.subtitle_style || 'Minimal'),
          now,
          now,
        );
      recordUsageEntry(db, {
        tenantId: ctx.tenantId,
        ownerUid: uid,
        channelId,
        provider: generated.provider,
        model: generated.model,
        operation: 'long_form_generate',
        videoSeconds: durationSec,
      });
      res.status(201).json({
        id: Number(info.lastInsertRowid),
        content_format: 'long_video',
        aspect_ratio: '16:9',
        rag_matches_used: rag.matches.length,
        ...generated,
      });
    } catch (err) {
      if (err instanceof ProviderError) return res.status(err.status).json({ detail: err.message, code: err.code });
      res.status(502).json({ detail: redactSecrets(err) });
    }
  });

  app.get('/api/episodes', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = req.query.channel_id ? Number(req.query.channel_id) : null;
    const rows = (
      channelId
        ? db
            .prepare('SELECT * FROM video_episodes WHERE owner_uid = ? AND channel_id = ? ORDER BY series_id, episode_number ASC')
            .all(uid, channelId)
        : db.prepare('SELECT * FROM video_episodes WHERE owner_uid = ? ORDER BY created_at DESC LIMIT 100').all(uid)
    ) as Array<Record<string, unknown>>;
    res.json(
      rows.map((r) => ({
        ...r,
        characters: (() => {
          try {
            return JSON.parse(String(r.characters_json || '[]'));
          } catch {
            return [];
          }
        })(),
        future_ideas: (() => {
          try {
            return JSON.parse(String(r.future_ideas_json || '[]'));
          } catch {
            return [];
          }
        })(),
      })),
    );
  });

  app.post('/api/episodes/generate', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const channelId = Number(req.body?.channel_id);
    const seriesTitle = String(req.body?.series_title || '').trim();
    const premise = String(req.body?.premise || '').trim();
    if (!seriesTitle || premise.length < 4) {
      return res.status(422).json({ detail: 'series_title and premise (min 4 chars) are required.' });
    }
    const channel = db.prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?').get(channelId, uid) as
      | Record<string, unknown>
      | undefined;
    if (!channel) return res.status(404).json({ detail: 'Channel not found' });

    const seriesId =
      typeof req.body?.series_id === 'string' && req.body.series_id.trim()
        ? req.body.series_id.trim().slice(0, 80)
        : seriesTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60) || `series-${Date.now()}`;

    const prevEpisodes = db
      .prepare('SELECT episode_number, title, recap_summary, continuity_notes, characters_json FROM video_episodes WHERE owner_uid = ? AND channel_id = ? AND series_id = ? ORDER BY episode_number ASC')
      .all(uid, channelId, seriesId) as Array<{
      episode_number: number;
      title: string;
      recap_summary: string;
      continuity_notes: string;
      characters_json: string;
    }>;

    const nextEpisodeNumber = prevEpisodes.length > 0 ? prevEpisodes[prevEpisodes.length - 1].episode_number + 1 : 1;
    let existingCharacters: Array<{ name: string; role: string; voice_profile: string; personality: string }> = Array.isArray(req.body?.characters)
      ? req.body.characters
      : [];
    if (existingCharacters.length === 0 && prevEpisodes.length > 0) {
      try {
        existingCharacters = JSON.parse(prevEpisodes[prevEpisodes.length - 1].characters_json || '[]');
      } catch {
        existingCharacters = [];
      }
    }

    const niche = db.prepare('SELECT name FROM niches WHERE id = ?').get(Number(channel.niche_id)) as { name: string } | undefined;
    const settings = getOrInitUserSettings(db, uid);
    const isLong = req.body?.aspect_ratio === '16:9' || req.body?.format_mode === 'long_form';
    const durationSec = Math.max(30, Number(req.body?.duration_seconds) || (isLong ? 300 : 55));

    try {
      const pkg = await generateStorytellerEpisodeDraft({
        seriesTitle,
        episodeNumber: nextEpisodeNumber,
        premise,
        language: String(req.body?.language || channel.language || 'English'),
        formatMode: isLong ? 'long_form' : 'shorts',
        durationSeconds: durationSec,
        characters: existingCharacters,
        previousEpisodes: prevEpisodes.map((p) => ({
          episode_number: p.episode_number,
          title: p.title,
          recap_summary: p.recap_summary,
          continuity_notes: p.continuity_notes,
        })),
        niche: niche?.name || 'Storytelling',
        audience: String(channel.audience || ''),
        geminiModel: settings.gemini_model,
        ollamaUrl: settings.ollama_url,
        ollamaModel: settings.ollama_model,
        freeTierOnly: Boolean(settings.free_tier_only),
      });

      const now = nowIso();
      const aspectRatio = isLong ? '16:9' : '9:16';
      const contentInfo = db
        .prepare(
          `INSERT INTO content_projects (
             tenant_id, owner_uid, channel_id, title, hook, topic, language, duration_seconds,
             content_format, aspect_ratio, series_id, episode_number, tone, script, description,
             hashtags_json, scenes_json, claims_to_check_json, source_urls_json, sourced_facts_json,
             creative_suggestions_json, provider_name, model_id, presenter_mode, subtitle_style,
             approval_status, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'storyteller', ?, ?, ?, 'Cinematic narrative', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'character_only', 'High Contrast', 'pending_review', 'draft', ?, ?)`,
        )
        .run(
          ctx.tenantId,
          uid,
          channelId,
          pkg.draft.title,
          pkg.draft.hook,
          `${seriesTitle} Ep ${nextEpisodeNumber}: ${premise}`.slice(0, 280),
          String(req.body?.language || channel.language || 'English'),
          durationSec,
          aspectRatio,
          seriesId,
          nextEpisodeNumber,
          pkg.draft.script,
          pkg.draft.description,
          JSON.stringify(pkg.draft.hashtags),
          JSON.stringify(pkg.draft.suggested_scenes),
          JSON.stringify(pkg.draft.claims_to_check),
          JSON.stringify(pkg.draft.cited_source_urls),
          JSON.stringify(pkg.draft.sourced_facts),
          JSON.stringify(pkg.draft.creative_suggestions),
          pkg.draft.provider,
          pkg.draft.model,
          now,
          now,
        );

      const contentId = Number(contentInfo.lastInsertRowid);
      const epInfo = db
        .prepare(
          `INSERT INTO video_episodes (
             tenant_id, owner_uid, channel_id, series_id, series_title, episode_number,
             content_id, title, recap_summary, continuity_notes, next_episode_hook,
             characters_json, future_ideas_json, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
        )
        .run(
          ctx.tenantId,
          uid,
          channelId,
          seriesId,
          seriesTitle,
          nextEpisodeNumber,
          contentId,
          pkg.draft.title,
          pkg.recap_summary,
          pkg.continuity_notes,
          pkg.next_episode_hook,
          JSON.stringify(pkg.characters),
          JSON.stringify(pkg.future_episode_ideas),
          now,
          now,
        );

      res.status(201).json({
        episode_id: Number(epInfo.lastInsertRowid),
        content_id: contentId,
        series_id: seriesId,
        ...pkg,
      });
    } catch (err) {
      if (err instanceof ProviderError) return res.status(err.status).json({ detail: err.message, code: err.code });
      res.status(502).json({ detail: redactSecrets(err) });
    }
  });

  app.get('/api/exports/:channel_id/:content_id/thumbnail', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = Number(req.params.channel_id);
    const contentId = Number(req.params.content_id);
    if (!Number.isInteger(channelId) || channelId <= 0 || !Number.isInteger(contentId) || contentId <= 0) {
      return res.status(400).json({ detail: 'Invalid channel or content ID' });
    }
    const row = db
      .prepare('SELECT thumbnail_path FROM content_projects WHERE id = ? AND channel_id = ? AND owner_uid = ?')
      .get(contentId, channelId, uid) as { thumbnail_path: string | null } | undefined;
    if (!row || !row.thumbnail_path) return res.status(404).json({ detail: 'Thumbnail not generated yet' });
    let safe = '';
    try {
      safe = resolveConfinedStudioFile(EXPORTS_DIR, row.thumbnail_path, { expectedOwnerUid: uid });
    } catch {
      return res.status(403).json({ detail: 'Access denied' });
    }
    try {
      if (!fs.existsSync(safe) || !fs.statSync(safe).isFile()) {
        return res.status(404).json({ detail: 'Thumbnail missing on disk' });
      }
      return res.sendFile(safe, { dotfiles: 'deny' }, (err) => {
        if (!err || res.headersSent) return;
        const code = (err as { code?: string }).code;
        if (code === 'ENOENT') {
          res.status(404).json({ detail: 'Thumbnail missing on disk' });
          return;
        }
        res.status(500).json({ detail: redactSecrets(err) || 'Failed to read thumbnail file' });
      });
    } catch (err) {
      if (!res.headersSent) {
        return res.status(500).json({ detail: redactSecrets(err) || 'Failed to read thumbnail file' });
      }
      return;
    }
  });

  app.post('/api/content/:content_id/quality-check', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const contentId = Number(req.params.content_id);
    try {
      const result = await runContentQualityGate(db, uid, contentId, { persist: true, notifyOnFail: false });
      res.json(result);
    } catch (err) {
      const status = (err as { status?: number })?.status || 500;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  // =========================================================================
  // --- RAG Memory, Voice Profiles, AI Routing, Training JSONL & Reports ----
  // =========================================================================
  app.get('/api/rag/chunks', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const channelId = req.query.channel_id ? Number(req.query.channel_id) : null;
    const rows = (
      channelId
        ? db
            .prepare(
              'SELECT id, channel_id, source_type, title, chunk_text, chunk_index, embedding_model, metadata_json, created_at FROM knowledge_chunks WHERE tenant_id = ? AND owner_uid = ? AND (channel_id = ? OR channel_id IS NULL) ORDER BY created_at DESC LIMIT 100',
            )
            .all(ctx.tenantId, uid, channelId)
        : db
            .prepare(
              'SELECT id, channel_id, source_type, title, chunk_text, chunk_index, embedding_model, metadata_json, created_at FROM knowledge_chunks WHERE tenant_id = ? AND owner_uid = ? ORDER BY created_at DESC LIMIT 100',
            )
            .all(ctx.tenantId, uid)
    ) as Array<Record<string, unknown>>;
    res.json({ chunks: rows });
  });

  app.post('/api/rag/ingest', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const title = String(req.body?.title || '').trim();
    const text = String(req.body?.text || '').trim();
    if (!title || text.length < 10) {
      return res.status(422).json({ detail: 'Title and knowledge text (min 10 chars) are required.' });
    }
    const channelId = req.body?.channel_id ? Number(req.body.channel_id) : null;
    const settings = getOrInitUserSettings(db, uid);
    const out = await ingestKnowledgeDocument(db, {
      tenantId: ctx.tenantId,
      ownerUid: uid,
      channelId,
      sourceType: String(req.body?.source_type || 'brand_note').slice(0, 40),
      title,
      text,
      ollamaUrl: settings.ollama_url || config.ollamaUrl,
      fetchFn,
    });
    res.status(201).json(out);
  });

  app.post('/api/rag/query', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const query = String(req.body?.query || '').trim();
    if (!query) return res.status(422).json({ detail: 'Search query is required.' });
    const channelId = req.body?.channel_id ? Number(req.body.channel_id) : null;
    const settings = getOrInitUserSettings(db, uid);
    const result = await retrieveChannelRagContext(db, {
      tenantId: ctx.tenantId,
      ownerUid: uid,
      channelId,
      query,
      limit: Number(req.body?.limit || 5),
      ollamaUrl: settings.ollama_url || config.ollamaUrl,
      fetchFn,
    });
    res.json(result);
  });

  app.delete('/api/rag/chunks/:id', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const id = Number(req.params.id);
    db.prepare('DELETE FROM knowledge_chunks WHERE id = ? AND tenant_id = ? AND owner_uid = ?').run(id, ctx.tenantId, uid);
    res.json({ deleted: true });
  });

  app.get('/api/voice-profiles', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare('SELECT * FROM voice_profiles WHERE owner_uid = ? ORDER BY created_at DESC')
      .all(uid);
    res.json({ voices: VALID_GEMINI_TTS_VOICES, effects: VALID_TTS_EFFECTS, profiles: rows });
  });

  app.post('/api/voice-profiles', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const name = String(req.body?.name || '').trim().slice(0, 80);
    if (name.length < 2) return res.status(422).json({ detail: 'Voice profile name is required.' });
    const now = nowIso();
    const info = db
      .prepare(
        `INSERT INTO voice_profiles (
           tenant_id, owner_uid, channel_id, name, provider, voice_id, effect_preset,
           language, speaking_rate, character_role, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ctx.tenantId,
        uid,
        req.body?.channel_id ? Number(req.body.channel_id) : null,
        name,
        req.body?.provider === 'elevenlabs' ? 'elevenlabs' : 'gemini',
        String(req.body?.voice_id || 'Kore').slice(0, 80),
        String(req.body?.effect_preset || 'studio').slice(0, 40),
        String(req.body?.language || 'English').slice(0, 40),
        Number(req.body?.speaking_rate || 1.0),
        String(req.body?.character_role || 'Host').slice(0, 80),
        now,
        now,
      );
    res.status(201).json(db.prepare('SELECT * FROM voice_profiles WHERE id = ?').get(info.lastInsertRowid));
  });

  app.get('/api/models/providers', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const settings = getOrInitUserSettings(db, uid);
    const workers = listWorkerDevices(db, uid);
    const recentUsage = db
      .prepare(
        `SELECT provider, model, COUNT(*) as calls, ROUND(AVG(latency_ms)) as avg_latency_ms, SUM(CASE WHEN status = 'ok' THEN 0 ELSE 1 END) as errors
         FROM usage_ledger
         WHERE owner_uid = ?
         GROUP BY provider, model
         ORDER BY calls DESC LIMIT 20`,
      )
      .all(uid);

    res.json({
      gemini: {
        configured: Boolean(config.geminiApiKey),
        active_model: settings.gemini_model || config.geminiModel,
        fallback_chain: buildGeminiFallbackChain(settings.gemini_model || config.geminiModel, Boolean(settings.free_tier_only)),
        recommended_tasks: ['research', 'topic_analysis', 'content_planning', 'complex_scripts', 'metadata', 'strategic_analysis'],
      },
      ollama: {
        configured: Boolean(settings.ollama_url || config.ollamaUrl),
        url: settings.ollama_url || config.ollamaUrl,
        active_model: settings.ollama_model || config.ollamaModel,
        initial_models: ['qwen3:8b', 'qwen3:4b', 'llama3.2:latest', 'nomic-embed-text'],
        recommended_tasks: ['script_rewriting', 'content_adaptation', 'local_generation', 'feedback_analysis', 'rag_retrieval'],
        online_workers: workers.filter((w) => w.status === 'online' || w.status === 'busy').length,
      },
      routing_mode: normalizeRoutingMode(settings.routing_mode, 'intelligent'),
      available_routing_modes: ROUTING_MODES,
      cloud_fallback_enabled: Boolean(settings.cloud_fallback_enabled ?? 1),
      local_fallback_enabled: Boolean(settings.local_fallback_enabled ?? 1),
      usage_summary: recentUsage,
    });
  });

  app.post('/api/models/route-test', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const settings = getOrInitUserSettings(db, uid);
    const taskKind = String(req.body?.task_kind || 'script_rewriting') as AiTaskKind;
    const promptText = String(req.body?.prompt || 'Write a concise 2-sentence YouTube Shorts hook about disciplined saving.').slice(0, 4000);
    const effectiveRoutingMode = req.body?.routing_mode
      ? normalizeRoutingMode(req.body.routing_mode, normalizeRoutingMode(settings.routing_mode, 'intelligent'))
      : normalizeRoutingMode(settings.routing_mode, 'intelligent');
    try {
      const result = await routeAiJsonTask({
        taskKind,
        routingMode: effectiveRoutingMode,
        systemText: 'Return valid JSON with keys: sample_output, rationale.',
        promptText,
        geminiModel: settings.gemini_model,
        ollamaUrl: typeof req.body?.ollama_url === 'string' ? req.body.ollama_url : settings.ollama_url,
        ollamaModel: typeof req.body?.ollama_model === 'string' ? req.body.ollama_model : settings.ollama_model,
        allowCloudFallback: Boolean(settings.cloud_fallback_enabled ?? 1),
        allowLocalFallback: Boolean(settings.local_fallback_enabled ?? 1),
        timeoutMs: Number(settings.ollama_timeout_ms || 45000),
        freeTierOnly: Boolean(settings.free_tier_only),
      });
      recordUsageEntry(db, {
        tenantId: ctx.tenantId,
        ownerUid: uid,
        provider: result.provider,
        model: result.model,
        operation: `route_test:${taskKind}`,
        latencyMs: result.latencyMs,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof ProviderError) return res.status(err.status).json({ detail: err.message, code: err.code });
      res.status(502).json({ detail: redactSecrets(err) });
    }
  });

  app.get('/api/usage/ledger', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare('SELECT * FROM usage_ledger WHERE owner_uid = ? ORDER BY created_at DESC LIMIT 120')
      .all(uid);
    res.json({ entries: rows });
  });

  app.get('/api/training/examples', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare('SELECT * FROM training_examples WHERE owner_uid = ? ORDER BY created_at DESC LIMIT 150')
      .all(uid);
    res.json({ examples: rows });
  });

  app.post('/api/training/examples', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const userPrompt = String(req.body?.user_prompt || '').trim();
    const idealOutput = String(req.body?.ideal_output || '').trim();
    if (!userPrompt || idealOutput.length < 15) {
      return res.status(422).json({ detail: 'user_prompt and ideal_output (min 15 chars) are required.' });
    }
    const now = nowIso();
    const info = db
      .prepare(
        `INSERT INTO training_examples (
           tenant_id, owner_uid, channel_id, training_profile_id, user_prompt,
           ideal_output, quality_score, source_type, approved, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        ctx.tenantId,
        uid,
        req.body?.channel_id ? Number(req.body.channel_id) : null,
        req.body?.training_profile_id ? Number(req.body.training_profile_id) : null,
        userPrompt.slice(0, 1500),
        idealOutput.slice(0, 6000),
        Math.min(100, Math.max(1, Number(req.body?.quality_score) || 85)),
        String(req.body?.source_type || 'manual').slice(0, 40),
        now,
      );
    res.status(201).json(db.prepare('SELECT * FROM training_examples WHERE id = ?').get(info.lastInsertRowid));
  });

  app.get('/api/training/dataset/export', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const channelId = req.query.channel_id ? Number(req.query.channel_id) : undefined;
    const minScore = req.query.min_score ? Number(req.query.min_score) : 60;
    const exported = exportTrainingDatasetJsonl(db, uid, { channelId, minScore });
    if (req.query.download === '1') {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="channel-training-dataset.jsonl"');
      return res.send(exported.jsonl);
    }
    res.json(exported);
  });

  app.get('/api/reports/daily', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const rows = db
      .prepare('SELECT * FROM daily_reports WHERE owner_uid = ? ORDER BY report_date DESC LIMIT 30')
      .all(uid) as Array<Record<string, unknown>>;
    const reports = rows.map((r) => {
      let summary: Record<string, unknown> = {};
      try {
        summary = JSON.parse(String(r.summary_json || '{}'));
      } catch {
        summary = {};
      }
      return { ...r, summary };
    });
    res.json({ reports, delivery_mode: getConfiguredReportDeliveryMode() });
  });

  app.post('/api/reports/daily/preview', requireAuth, (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const digest = buildDailyReportDigest(db, {
      ownerUid: uid,
      tenantId: ctx.tenantId,
      reportDate: typeof req.body?.report_date === 'string' ? req.body.report_date : undefined,
    });
    res.json(digest);
  });

  app.post('/api/reports/daily/send', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.uid;
    const ctx = req.tenantContext!;
    const settings = getOrInitUserSettings(db, uid);
    try {
      const result = await dispatchDailyReportForOwner(db, {
        ownerUid: uid,
        tenantId: ctx.tenantId,
        recipientEmail:
          typeof req.body?.recipient_email === 'string' && req.body.recipient_email.trim()
            ? req.body.recipient_email.trim()
            : settings.report_email || req.authUser!.email,
        reportDate: typeof req.body?.report_date === 'string' ? req.body.report_date : undefined,
        force: req.body?.force === true,
        dryRun: req.body?.dry_run === true,
        fetchFn,
      });
      res.json(result);
    } catch (err) {
      const status = (err as { status?: number })?.status || 500;
      res.status(status).json({ detail: redactSecrets(err) });
    }
  });

  app.post('/api/reports/cron-dispatch', async (req: Request, res: Response) => {
    const cronSecret = (process.env.INTERNAL_CRON_SECRET || '').trim();
    if (!cronSecret) {
      return res.status(503).json({
        detail: 'INTERNAL_CRON_SECRET is not configured on the server.',
      });
    }
    const provided = String(req.headers['x-cron-secret'] || '');
    if (!verifySecretTextEqual(provided, cronSecret)) {
      return res.status(401).json({ detail: 'Invalid x-cron-secret header.' });
    }
    const sent = await dispatchDueMorningReportsIST(db);
    res.json({ dispatched: sent });
  });

  // Public Meta / Google OAuth Legal & Compliance Pages (no auth required for platform crawlers)
  const contactEmail = (config.adminEmail || 'vraj56630@gmail.com').trim();

  app.get(['/privacy', '/privacy-policy'], (_req: Request, res: Response) => {
    res.type('html').send(
      renderLegalDocumentHtml({
        title: 'Privacy Policy',
        subtitle: 'Universal AI Content Studio (content_os) · Last updated December 2026',
        contactEmail,
        bodyHtml: `
          <h2>1. Information We Collect</h2>
          <ul>
            <li><strong>Account Information:</strong> Your Firebase Authentication email address, display name, and user identifier when you sign in.</li>
            <li><strong>Connected Platform Data (Instagram, Facebook Pages, YouTube):</strong> When you explicitly authorize a channel via Meta OAuth (Facebook Login for Business / Instagram Login) or Google OAuth, we store your channel ID, username/label, granted scopes, and OAuth access/refresh tokens encrypted at rest using AES-256-GCM.</li>
            <li><strong>Creator Content &amp; Analytics:</strong> Video scripts, rendered MP4 media files, captions, scheduling preferences, and channel performance metrics (views, likes, comments, reach) retrieved on your behalf.</li>
          </ul>
          <h2>2. How We Use Meta / Instagram &amp; YouTube Data</h2>
          <p>We strictly use granted API permissions (including <code>instagram_basic</code>, <code>instagram_content_publish</code>, <code>pages_show_list</code>, <code>pages_read_engagement</code>, <code>instagram_business_basic</code>, <code>instagram_business_content_publish</code>, and YouTube upload/analytics scopes) solely to:</p>
          <ul>
            <li>Publish videos and Reels you create or schedule to your authorized Instagram Professional account or YouTube channel.</li>
            <li>Display channel analytics and publishing status inside your private studio workspace.</li>
          </ul>
          <p>We never sell your personal data, never share your OAuth tokens with third parties, and never post to your accounts without your configuration or approval.</p>
          <h2>3. Security &amp; Data Storage</h2>
          <p>OAuth tokens are encrypted server-side before database storage and never exposed to browser client code. Media assets are stored only in your configured workspace storage for video rendering and publishing.</p>
          <h2>4. Data Retention &amp; Deletion</h2>
          <p>You may disconnect any Instagram, Facebook, or YouTube account at any time inside the <strong>Channels</strong> tab (which immediately revokes and deletes stored encrypted tokens), or follow the <a href="/data-deletion">User Data Deletion</a> instructions.</p>
        `,
      }),
    );
  });

  app.get(['/terms', '/terms-of-service'], (_req: Request, res: Response) => {
    res.type('html').send(
      renderLegalDocumentHtml({
        title: 'Terms of Service',
        subtitle: 'Universal AI Content Studio (content_os) · Last updated December 2026',
        contactEmail,
        bodyHtml: `
          <h2>1. Authorized Use</h2>
          <p>You may only connect Instagram, Facebook, and YouTube accounts that you own or are authorized to manage, and you remain responsible for ensuring published content complies with Meta Platform Terms, Instagram Community Guidelines, and YouTube Terms of Service.</p>
          <h2>2. Content &amp; Automation Controls</h2>
          <p>Autonomous scheduling and publishing operate only after you authorize an account and enable your channel schedule or manual publish actions. You may pause automation or disconnect accounts at any time.</p>
          <h2>3. Support &amp; Contact</h2>
          <p>For questions or account assistance, contact <a href="mailto:${contactEmail}">${contactEmail}</a>.</p>
        `,
      }),
    );
  });

  app.get(['/data-deletion', '/data-deletion-instructions'], (req: Request, res: Response) => {
    const code = typeof req.query.code === 'string' ? req.query.code.replace(/[^a-zA-Z0-9_-]/g, '') : '';
    const record = code ? getDataDeletionStatusByCode(db, code) : null;
    const statusNote = code
      ? record
        ? `<p><strong>Deletion Request Status:</strong> Confirmation code <code>${escapeHtmlText(record.confirmation_code)}</code> is <strong>${escapeHtmlText(record.status)}</strong> (${record.revoked_accounts_count} linked Meta token(s) cleared, requested ${escapeHtmlText(record.requested_at)}${record.completed_at ? `, completed ${escapeHtmlText(record.completed_at)}` : ''}).</p>`
        : `<p><strong>Deletion Request Lookup:</strong> No deletion request was found for confirmation code <code>${escapeHtmlText(code)}</code>.</p>`
      : '';
    res.type('html').send(
      renderLegalDocumentHtml({
        title: 'User Data Deletion Instructions',
        subtitle: 'Universal AI Content Studio (content_os)',
        contactEmail,
        bodyHtml: `
          ${statusNote}
          <h2>Option 1: Instant Self-Service Disconnect (Recommended)</h2>
          <ol>
            <li>Sign in to <strong>Universal AI Content Studio</strong> and open the <strong>Channels</strong> tab.</li>
            <li>Click <strong>Disconnect</strong> on your Instagram or YouTube channel to immediately purge encrypted OAuth tokens, or click <strong>Delete</strong> to remove the channel record and its workspace data.</li>
          </ol>
          <h2>Option 2: Revoke via Facebook / Instagram Settings</h2>
          <ol>
            <li>Open your Facebook Account → <strong>Settings &amp; Privacy</strong> → <strong>Settings</strong> → <strong>Business Integrations</strong> (or Apps and Websites).</li>
            <li>Find <strong>content_os</strong> and click <strong>Remove</strong>.</li>
          </ol>
          <h2>Option 3: Email Deletion Request</h2>
          <p>Send an email to <a href="mailto:${escapeHtmlText(contactEmail)}">${escapeHtmlText(contactEmail)}</a> with your registered email address or Instagram username and we will delete all associated account records within 48 hours.</p>
        `,
      }),
    );
  });

  app.post('/data-deletion', express.urlencoded({ extended: false }), (req: Request, res: Response) => {
    const signedRequest = typeof req.body?.signed_request === 'string' ? req.body.signed_request.trim() : '';
    try {
      const verified = parseAndVerifyMetaSignedRequest(signedRequest);
      const origin = `${req.protocol}://${req.get('host') || '127.0.0.1:3000'}`;
      const result = executeMetaDataDeletionRequest(db, {
        metaUserId: verified.userId,
        signedRequestHash: hashSignedRequest(signedRequest),
        baseUrl: config.appUrl || origin,
      });
      return res.json({
        url: result.url,
        confirmation_code: result.confirmation_code,
        status: result.status,
      });
    } catch (err) {
      const status = (err as { status?: number })?.status || 400;
      const safeStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 400;
      return res.status(safeStatus).json({
        detail: err instanceof Error ? err.message : 'Invalid Meta data deletion request.',
      });
    }
  });

  app.use('/api', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    const status = (err as { status?: number; statusCode?: number })?.status ||
      (err as { statusCode?: number })?.statusCode ||
      500;
    const safeStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 500;
    return res.status(safeStatus).json({ detail: redactSecrets(err) || `API request failed (${safeStatus})` });
  });

  // --- Phase 1 Admin Durability, Backup, Worker Health & Safe Queue Reconciliation ---
  app.get('/api/admin/backups', requireAuth, requireAdmin, (_req, res) => {
    res.json({ backups: listBackupSnapshots() });
  });

  app.post('/api/admin/backups/create', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    try {
      const label = typeof req.body?.label === 'string' ? req.body.label : 'manual';
      const manifest = await createFullDatabaseBackup(db, { label, uploadToCloud: true });
      recordAuditLog(db, {
        actorUid: req.authUser!.uid,
        action: 'database_backup_created',
        resourceType: 'backup',
        resourceId: manifest.backupId,
        details: {
          sha256: manifest.sha256,
          integrityOk: manifest.integrityOk,
          cloudStorageUploaded: manifest.cloudStorageUploaded,
        },
      });
      res.status(201).json(manifest);
    } catch (err) {
      res.status(500).json({ detail: redactSecrets(err) || 'Failed to create database backup' });
    }
  });

  app.get('/api/admin/backups/status', requireAuth, requireAdmin, (_req, res) => {
    const snapshots = listBackupSnapshots();
    const latest = snapshots[0] || null;
    res.json({
      r2_configured: isObjectStorageConfigured(),
      media_storage: getMediaStorageStatus(),
      total_snapshots: snapshots.length,
      latest_snapshot: latest
        ? {
            backupId: latest.backupId,
            createdAt: latest.createdAt,
            dbSizeBytes: latest.dbSizeBytes,
            sha256: latest.sha256,
            integrityOk: latest.integrityOk,
            foreignKeyViolations: latest.foreignKeyViolations,
            cloudStorageUploaded: latest.cloudStorageUploaded,
            cloudStorageKey: latest.cloudStorageKey || null,
            cloudStorageNote: latest.cloudStorageNote || null,
          }
        : null,
    });
  });

  app.post('/api/admin/backups/r2', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    try {
      const label = typeof req.body?.label === 'string' ? req.body.label : 'r2-sync';
      const result = await backupDatabaseSnapshotToR2(db, { label });
      recordAuditLog(db, {
        actorUid: req.authUser!.uid,
        action: 'database_backup_r2_attempt',
        resourceType: 'backup',
        resourceId: result.backupId,
        details: {
          configured: result.configured,
          uploaded: result.uploaded,
          ok: result.ok,
          sha256: result.sha256,
        },
      });
      res.status(result.configured ? (result.ok ? 201 : 502) : 202).json(result);
    } catch (err) {
      res.status(500).json({ detail: redactSecrets(err) || 'Failed to run R2 backup snapshot' });
    }
  });

  app.get('/api/admin/workers/health', requireAuth, requireAdmin, (_req, res) => {
    res.json(getWorkerAndQueueHealth(db));
  });

  app.post('/api/admin/reconcile-queued', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const dryRun = req.body?.dry_run !== false;
    const report = reconcileOrphanedQueuedVideos(db, { dryRun });
    if (!dryRun) {
      recordAuditLog(db, {
        actorUid: req.authUser!.uid,
        action: 'orphaned_queued_reconciled',
        resourceType: 'content_projects',
        details: {
          totalInspected: report.totalInspected,
          movedToManualReview: report.movedToManualReview,
          enqueuedRenderJobs: report.enqueuedRenderJobs,
        },
      });
    }
    res.json(report);
  });

  // --- Phase 2 Admin Connected Accounts, Audit Logs, Data Deletions & Manual Reports ---
  app.get('/api/admin/connected-accounts', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const platformFilter = typeof req.query.platform === 'string' ? req.query.platform.trim().toLowerCase() : '';
    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

    const rows = db
      .prepare(
        `SELECT pa.id, pa.channel_id, pa.owner_uid, pa.tenant_id, pa.platform, pa.connected,
                pa.account_id, pa.account_label, pa.account_type, pa.granted_scopes,
                CASE WHEN pa.token_ciphertext IS NOT NULL AND pa.token_ciphertext != '' THEN 1 ELSE 0 END AS has_token,
                pa.expires_at, pa.last_refreshed_at, pa.last_error, pa.updated_at,
                c.name AS channel_name, c.active AS channel_active, c.automation_mode,
                u.email AS owner_email, u.display_name AS owner_name,
                t.name AS tenant_name
         FROM platform_accounts pa
         LEFT JOIN channels c ON c.id = pa.channel_id
         LEFT JOIN users u ON u.uid = pa.owner_uid
         LEFT JOIN tenants t ON t.id = pa.tenant_id
         ORDER BY pa.connected DESC, pa.updated_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;

    const nowMs = Date.now();
    const accounts = rows
      .map((r) => {
        const connected = Boolean(r.connected);
        const hasToken = Boolean(r.has_token);
        const expiresAt = r.expires_at ? String(r.expires_at) : null;
        const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
        const isExpired = Number.isFinite(expiresMs) && expiresMs <= nowMs;
        const isExpiringSoon = Number.isFinite(expiresMs) && expiresMs > nowMs && expiresMs - nowMs <= 7 * 24 * 3_600_000;
        const lastError = r.last_error ? redactSecrets(String(r.last_error)) : null;

        let healthStatus: 'healthy' | 'attention' | 'disconnected' | 'error' = 'disconnected';
        if (connected) {
          if (isExpired || lastError || !hasToken) healthStatus = 'error';
          else if (isExpiringSoon) healthStatus = 'attention';
          else healthStatus = 'healthy';
        } else if (lastError) {
          healthStatus = 'attention';
        }

        return {
          id: Number(r.id),
          channel_id: Number(r.channel_id),
          channel_name: String(r.channel_name || `Channel #${r.channel_id}`),
          channel_active: Boolean(r.channel_active),
          automation_mode: String(r.automation_mode || 'manual'),
          owner_uid: String(r.owner_uid || ''),
          owner_email: String(r.owner_email || ''),
          owner_name: String(r.owner_name || ''),
          tenant_id: String(r.tenant_id || ''),
          tenant_name: String(r.tenant_name || ''),
          platform: String(r.platform || ''),
          connected,
          has_encrypted_token: hasToken,
          account_id: String(r.account_id || ''),
          account_label: String(r.account_label || ''),
          account_type: String(r.account_type || ''),
          granted_scopes: String(r.granted_scopes || '')
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean),
          expires_at: expiresAt,
          is_expired: isExpired,
          is_expiring_soon: isExpiringSoon,
          last_refreshed_at: r.last_refreshed_at ? String(r.last_refreshed_at) : null,
          last_error: lastError,
          health_status: healthStatus,
          updated_at: String(r.updated_at || ''),
        };
      })
      .filter((a) => {
        if (platformFilter && platformFilter !== 'all' && a.platform !== platformFilter) return false;
        if (statusFilter === 'connected' && !a.connected) return false;
        if (statusFilter === 'disconnected' && a.connected) return false;
        if (statusFilter === 'attention' && !['attention', 'error'].includes(a.health_status)) return false;
        if (q) {
          const hay = [
            a.channel_name,
            a.account_label,
            a.account_id,
            a.owner_email,
            a.owner_name,
            a.tenant_name,
            a.platform,
          ]
            .join(' ')
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

    res.json({
      accounts,
      summary: {
        total: accounts.length,
        connected: accounts.filter((a) => a.connected).length,
        healthy: accounts.filter((a) => a.health_status === 'healthy').length,
        attention: accounts.filter((a) => a.health_status === 'attention' || a.health_status === 'error').length,
        disconnected: accounts.filter((a) => !a.connected).length,
        youtube: accounts.filter((a) => a.platform === 'youtube').length,
        instagram: accounts.filter((a) => a.platform === 'instagram').length,
      },
    });
  });

  app.post('/api/admin/connected-accounts/:channel_id/health', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const channelId = Number(req.params.channel_id);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      return res.status(422).json({ detail: 'Invalid channel_id.' });
    }
    const row = db
      .prepare(
        `SELECT pa.channel_id, pa.owner_uid, pa.tenant_id, pa.platform, pa.connected, pa.account_id,
                pa.account_label, pa.granted_scopes, pa.expires_at, pa.last_error,
                CASE WHEN pa.token_ciphertext IS NOT NULL AND pa.token_ciphertext != '' THEN 1 ELSE 0 END AS has_token
         FROM platform_accounts pa
         WHERE pa.channel_id = ?`,
      )
      .get(channelId) as Record<string, unknown> | undefined;
    if (!row) {
      return res.status(404).json({ detail: 'Connected account record not found.' });
    }
    const connected = Boolean(row.connected);
    const hasToken = Boolean(row.has_token);
    const expiresAt = row.expires_at ? String(row.expires_at) : null;
    const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
    const isExpired = Number.isFinite(expiresMs) && expiresMs <= Date.now();
    const isExpiringSoon = Number.isFinite(expiresMs) && expiresMs > Date.now() && expiresMs - Date.now() <= 7 * 24 * 3_600_000;
    const platform = String(row.platform || '');
    const oauthConfigured =
      platform === 'youtube'
        ? Boolean(config.googleClientId && config.googleClientSecret)
        : Boolean(config.metaAppId && config.metaAppSecret);
    const issues: string[] = [];
    if (!oauthConfigured) issues.push(`Server OAuth credentials for ${platform} are not configured.`);
    if (connected && !hasToken) issues.push('Account marked connected, but encrypted token is missing.');
    if (connected && isExpired) issues.push('OAuth token has expired and requires reconnection.');
    if (connected && isExpiringSoon) issues.push('OAuth token expires within 7 days.');
    if (row.last_error) issues.push(`Last error: ${redactSecrets(String(row.last_error))}`);

    const healthStatus = !connected ? 'disconnected' : issues.length === 0 ? 'healthy' : isExpired || !hasToken ? 'error' : 'attention';
    recordAuditLog(db, {
      tenantId: String(row.tenant_id || '') || undefined,
      actorUid: req.authUser!.uid,
      actorRole: req.authUser!.role,
      action: 'admin_connected_account_health_checked',
      resourceType: 'platform_account',
      resourceId: String(channelId),
      details: { platform, health_status: healthStatus, issue_count: issues.length },
    });

    res.json({
      channel_id: channelId,
      platform,
      connected,
      has_encrypted_token: hasToken,
      oauth_server_configured: oauthConfigured,
      expires_at: expiresAt,
      health_status: healthStatus,
      issues,
      checked_at: nowIso(),
    });
  });

  app.post('/api/admin/connected-accounts/:channel_id/disconnect', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const channelId = Number(req.params.channel_id);
    if (!Number.isInteger(channelId) || channelId <= 0) {
      return res.status(422).json({ detail: 'Invalid channel_id.' });
    }
    const row = db
      .prepare('SELECT channel_id, owner_uid, tenant_id, platform, account_label FROM platform_accounts WHERE channel_id = ?')
      .get(channelId) as { channel_id: number; owner_uid: string; tenant_id: string; platform: string; account_label: string } | undefined;
    if (!row) {
      return res.status(404).json({ detail: 'Connected account record not found.' });
    }
    try {
      await disconnectChannelAccount(db, row.owner_uid, channelId);
      recordAuditLog(db, {
        tenantId: row.tenant_id || undefined,
        actorUid: req.authUser!.uid,
        actorRole: req.authUser!.role,
        action: 'admin_connected_account_disconnected',
        resourceType: 'platform_account',
        resourceId: String(channelId),
        details: { platform: row.platform, owner_uid: row.owner_uid, account_label: row.account_label },
      });
      res.json({ disconnected: true, channel_id: channelId, platform: row.platform });
    } catch (err) {
      res.status(500).json({ detail: redactSecrets(err) || 'Failed to disconnect account.' });
    }
  });

  app.get('/api/admin/audit-logs', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const actionFilter = typeof req.query.action === 'string' ? req.query.action.trim() : '';
    const rows = actionFilter
      ? db
          .prepare('SELECT id, tenant_id, actor_uid, actor_role, action, resource_type, resource_id, details_json, created_at FROM audit_logs WHERE action = ? ORDER BY created_at DESC LIMIT ?')
          .all(actionFilter, limit)
      : db
          .prepare('SELECT id, tenant_id, actor_uid, actor_role, action, resource_type, resource_id, details_json, created_at FROM audit_logs ORDER BY created_at DESC LIMIT ?')
          .all(limit);
    res.json({ logs: rows });
  });

  app.get('/api/admin/data-deletion-requests', requireAuth, requireAdmin, (_req, res) => {
    res.json({ requests: listRecentDataDeletionRequests(db, 100) });
  });

  app.post('/api/admin/reports/daily/generate', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const targetOwnerUid =
      typeof req.body?.owner_uid === 'string' && req.body.owner_uid.trim()
        ? req.body.owner_uid.trim()
        : req.authUser!.uid;
    const settings = getOrInitUserSettings(db, targetOwnerUid);
    const result = await dispatchDailyReportForOwner(db, {
      ownerUid: targetOwnerUid,
      recipientEmail: settings.report_email || req.authUser!.email,
      reportDate: typeof req.body?.report_date === 'string' ? req.body.report_date : undefined,
      timezone: typeof req.body?.timezone === 'string' ? req.body.timezone : settings.timezone,
      force: req.body?.force === true,
      dryRun: req.body?.dry_run === true,
      fetchFn,
    });
    recordAuditLog(db, {
      actorUid: req.authUser!.uid,
      actorRole: req.authUser!.role,
      action: 'admin_daily_report_triggered',
      resourceType: 'daily_report',
      resourceId: `${targetOwnerUid}_${result.reportDate}`,
      details: { status: result.status, dry_run: req.body?.dry_run === true, force: req.body?.force === true },
    });
    res.json(result);
  });

  // --- Stage 3C: Readiness Probe (deep check — NOT polled by idle uptime monitors) ---
  app.get('/api/ready', async (_req: Request, res: Response) => {
    const mode = resolveDataBackendMode();
    let sqliteOk = false;
    try {
      const ping = db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
      sqliteOk = ping?.ok === 1;
    } catch {
      sqliteOk = false;
    }

    let postgresStatus: { configured: boolean; ok?: boolean; latencyMs?: number; error?: string } = {
      configured: isPostgresConfigured(),
    };
    if (mode === 'postgres' && isPostgresConfigured()) {
      const pgCheck = await checkPostgresReady(getPostgresPool());
      postgresStatus = { configured: true, ok: pgCheck.ok, latencyMs: pgCheck.latencyMs, ...(pgCheck.error ? { error: pgCheck.error } : {}) };
    }

    const toolchain = await detectMediaToolchain();
    const appSecretLoaded = Boolean(config.appSecret && config.appSecret.length >= 16);
    const dbReady = mode === 'postgres' ? Boolean(postgresStatus.ok) : sqliteOk;
    const ready = dbReady && appSecretLoaded;

    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      data_backend: mode,
      sqlite_ok: sqliteOk,
      postgres: postgresStatus,
      app_secret_loaded: appSecretLoaded,
      app_secret_source: config.appSecretSource,
      ffmpeg_available: toolchain.ffmpegAvailable,
      media_storage_provider: config.mediaStorageProvider,
      firestore_dual_write_enabled:
        mode !== 'postgres' && String(process.env.DISABLE_FIRESTORE_DUAL_WRITE || '').toLowerCase() !== 'true',
    });
  });

  // --- Stage 3C: Authoritative Capabilities (disables Firestore dual-write on Postgres) ---
  app.get('/api/system/capabilities', requireAuth, (_req: AuthedRequest, res: Response) => {
    const mode = resolveDataBackendMode();
    const dualWriteDisabled =
      mode === 'postgres' || String(process.env.DISABLE_FIRESTORE_DUAL_WRITE || '').toLowerCase() === 'true';
    res.json({
      data_backend: mode,
      authoritative_db: mode === 'postgres' ? 'neon_postgres' : 'sqlite',
      firestore_dual_write_enabled: !dualWriteDisabled,
      free_tier_only: isGeminiFreeTierOnly(),
      review_mode_mandatory: true,
      worker_mode: String(process.env.WORKER_MODE || 'embedded').toLowerCase(),
      gemini_rpm_limit: getConfiguredGeminiRpmLimit(),
      gemini_pause_state: getGeminiPauseState(),
    });
  });

  // --- Stage 3C: Free-Tier Resource Usage & Quotas ---
  app.get('/api/system/quotas', requireAuth, async (_req: AuthedRequest, res: Response) => {
    ensureResourceUsageTableSync(db);
    const resources = await listResourceUsageSummary(db);
    res.json({
      free_tier_only: isGeminiFreeTierOnly(),
      gemini: {
        quota: getGeminiQuotaStatus(),
        rpm_limit: getConfiguredGeminiRpmLimit(),
        pause_state: getGeminiPauseState(),
      },
      resources,
      disclaimer:
        'App counters measure Express-originated operations accurately. SDK retries, direct presigned downloads, and exact billing meters require provider-dashboard reconciliation. Zero cost and unlimited uptime are not guaranteed.',
    });
  });

  // --- Stage 3C: Hardened HMAC + Timestamp + Nonce Replay-Protected Cron Tick ---
  app.post('/api/cron/tick', async (req: Request, res: Response) => {
    const startedAt = Date.now();
    const ring = getConfiguredCronKeyRing();
    if (!ring) {
      return res.status(503).json({
        detail: 'CRON_SIGNING_KEY_CURRENT is not configured on the server.',
      });
    }

    ensureCronTablesSync(db);
    ensureQueueColumnsSync(db);
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body || {}), 'utf8');

    let verified: { keyId: string; windowKey: string; nonce: string };
    try {
      verified = await verifyAndConsumeCronRequest(db, ring, {
        keyId: String(req.headers['x-cron-key-id'] || ''),
        timestamp: String(req.headers['x-cron-timestamp'] || ''),
        nonce: String(req.headers['x-cron-nonce'] || ''),
        signature: String(req.headers['x-cron-signature'] || ''),
        rawBody,
      });
    } catch (err) {
      if (err instanceof CronAuthError) {
        return res.status(err.status).json({ detail: err.message, code: err.code });
      }
      return res.status(401).json({ detail: 'Cron authentication failed.' });
    }

    const claimed = await claimCronExecutionWindow(db, verified.windowKey);
    if (!claimed) {
      return res.json({ status: 'ok', skipped: true, reason: 'window_already_executed', window_key: verified.windowKey });
    }

    try {
      const leaseSweep = await reclaimExpiredAtomicLeases(db);
      const workerReclaimed = reclaimExpiredWorkerLeases(db);
      const reportsDispatched = await dispatchDueMorningReportsIST(db);
      const durationMs = Date.now() - startedAt;
      await completeCronExecutionWindow(db, {
        windowKey: verified.windowKey,
        status: 'completed',
        jobsClaimed: leaseSweep.reclaimedRenders,
        durationMs,
      });
      return res.json({
        status: 'ok',
        skipped: false,
        window_key: verified.windowKey,
        reclaimed_renders: leaseSweep.reclaimedRenders,
        held_uploads_for_review: leaseSweep.heldUploadsForReview,
        worker_leases_reclaimed: workerReclaimed,
        reports_dispatched: reportsDispatched,
        duration_ms: durationMs,
      });
    } catch (err) {
      await completeCronExecutionWindow(db, {
        windowKey: verified.windowKey,
        status: 'failed',
        jobsClaimed: 0,
        durationMs: Date.now() - startedAt,
      });
      return res.status(500).json({ detail: redactSecrets(err) });
    }
  });

  // --- Stage 3C: Explicit Dual-Proof Firebase Account Linking (NEVER merges on email alone) ---
  app.post('/api/auth/link-firebase', authRateLimiter, requireAuth, async (req: AuthedRequest, res: Response) => {
    const legacyUser = req.authUser!;
    if (legacyUser.authType === 'firebase') {
      return res.status(409).json({
        detail: 'Current session is already a Firebase identity. Sign in with the legacy password session first to link it.',
      });
    }
    const firebaseIdToken = String(req.body?.firebase_id_token || '').trim();
    const confirmLink = req.body?.confirm === true;
    if (!firebaseIdToken || !confirmLink) {
      return res.status(422).json({
        detail: 'Both a fresh firebase_id_token and explicit confirm: true are required. Identities are never merged by email alone.',
      });
    }

    const verifier = options?.tokenVerifier || defaultFirebaseTokenVerifier;
    let firebaseUser: { uid: string; email: string; emailVerified: boolean; name?: string };
    try {
      firebaseUser = await verifier(firebaseIdToken);
    } catch {
      return res.status(401).json({ detail: 'Invalid or expired Firebase ID token.' });
    }

    if (!firebaseUser.uid || firebaseUser.uid === legacyUser.uid) {
      return res.status(422).json({ detail: 'Target Firebase UID must be distinct from the current legacy session UID.' });
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS account_link_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        legacy_uid TEXT NOT NULL,
        firebase_uid TEXT NOT NULL,
        linked_by_uid TEXT NOT NULL,
        verification_method TEXT NOT NULL CHECK (verification_method IN ('dual_session_proof')),
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);

    const now = nowIso();
    db.prepare(
      `INSERT INTO account_link_events (legacy_uid, firebase_uid, linked_by_uid, verification_method, notes, created_at)
       VALUES (?, ?, ?, 'dual_session_proof', ?, ?)`,
    ).run(
      legacyUser.uid,
      firebaseUser.uid,
      legacyUser.uid,
      'Explicit dual-session proof verified (legacy session + Firebase ID token).',
      now,
    );

    recordAuditLog(db, {
      actorUid: legacyUser.uid,
      actorRole: legacyUser.role,
      action: 'auth.account_link_requested',
      resourceType: 'user',
      resourceId: firebaseUser.uid,
      details: { legacy_uid: legacyUser.uid, firebase_uid: firebaseUser.uid, method: 'dual_session_proof' },
    });

    return res.json({
      linked_event_recorded: true,
      legacy_uid: legacyUser.uid,
      firebase_uid: firebaseUser.uid,
      verification_method: 'dual_session_proof',
      note: 'Identity link verified and audited. Data ownership migration remains an explicit admin-reviewed operation.',
    });
  });

  // --- Stage 3C: Human-Only Review Mode Approval Ledger ---
  app.post('/api/projects/:id/review-approval', requireAuth, (req: AuthedRequest, res: Response) => {
    const contentId = Number(req.params.id);
    if (!Number.isInteger(contentId) || contentId <= 0) {
      return res.status(422).json({ detail: 'Invalid project ID.' });
    }
    const platform = String(req.body?.platform || '').trim().toLowerCase() as PublishPlatform;
    const decision = String(req.body?.decision || '').trim().toLowerCase() as ApprovalDecision;
    if ((platform !== 'youtube' && platform !== 'instagram') || !['approved', 'rejected', 'revoked'].includes(decision)) {
      return res.status(422).json({ detail: 'Valid platform (youtube|instagram) and decision (approved|rejected|revoked) are required.' });
    }

    const project = db
      .prepare('SELECT id, owner_uid, channel_id, tenant_id, title, caption_text, script, rendered_path FROM content_projects WHERE id = ? AND owner_uid = ?')
      .get(contentId, req.authUser!.uid) as
      | {
          id: number;
          owner_uid: string;
          channel_id: number;
          tenant_id: string;
          title: string;
          caption_text: string;
          script: string;
          rendered_path: string | null;
        }
      | undefined;

    if (!project) {
      return res.status(404).json({ detail: 'Project not found or not owned by this account.' });
    }

    const contentSha256 = computePublishContentHash({
      contentId: project.id,
      channelId: project.channel_id,
      platform,
      title: project.title,
      caption: project.caption_text || '',
      script: project.script || '',
      renderedPath: project.rendered_path || '',
    });

    try {
      const saved = recordHumanPublishApproval(db, {
        tenantId: project.tenant_id,
        ownerUid: project.owner_uid,
        channelId: project.channel_id,
        contentId: project.id,
        platform,
        contentSha256,
        approverUid: req.authUser!.uid,
        approverRole: req.authUser!.role,
        actorType: 'human',
        decision,
        note: typeof req.body?.note === 'string' ? req.body.note : '',
        ttlSeconds: Number(req.body?.ttl_seconds) || 86400,
      });

      recordAuditLog(db, {
        actorUid: req.authUser!.uid,
        actorRole: req.authUser!.role,
        action: `review_approval.${decision}`,
        resourceType: 'content_project',
        resourceId: project.id,
        details: { platform, content_sha256: contentSha256, approval_id: saved.id },
      });

      return res.json({
        approval_id: saved.id,
        content_id: project.id,
        platform,
        decision,
        content_sha256: contentSha256,
        approved_at: saved.approvedAt,
        expires_at: saved.expiresAt,
      });
    } catch (err) {
      if (err instanceof PublishApprovalError) {
        return res.status(err.status).json({ detail: err.message, code: err.code });
      }
      return res.status(500).json({ detail: redactSecrets(err) });
    }
  });

  app.get('/api/projects/:id/review-approval', requireAuth, (req: AuthedRequest, res: Response) => {
    const contentId = Number(req.params.id);
    if (!Number.isInteger(contentId) || contentId <= 0) {
      return res.status(422).json({ detail: 'Invalid project ID.' });
    }
    ensurePublishApprovalsTableSync(db);
    const rows = db
      .prepare(
        `SELECT id, platform, content_sha256, approver_uid, approver_role, decision, note, approved_at, expires_at
         FROM publish_approvals
         WHERE content_id = ? AND owner_uid = ?
         ORDER BY id DESC LIMIT 20`,
      )
      .all(contentId, req.authUser!.uid);
    res.json({ approvals: rows });
  });

  return app;
}
