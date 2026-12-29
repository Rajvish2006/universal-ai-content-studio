import type Database from 'better-sqlite3';
import { config } from '../config.ts';
import { addOwnerLog, createNotification, getOrInitUserSettings, nowIso, recordUsageEntry } from '../db.ts';
import { generateDraftWithProviderFallback, generateLongFormVideoDraft } from './llm.ts';
import { getDefaultGeminiModel } from './geminiGateway.ts';
import {
  buildSpokenNarrationScript,
  buildSrtSubtitles,
  extractCaptionSegments,
  generateOptionalNarration,
  getOwnerExportPath,
  getOwnerNarrationPath,
  mergeBuildParts,
  probeMediaDuration,
  remuxNarrationIntoVideo,
  resolveTtsStyleTone,
  runPersistentRenderJob,
  type BuildPartsMap,
} from './media.ts';
import { generateVideoThumbnailPng } from './visuals.ts';
import { publishToInstagramReel, publishToYouTube, createDeterministicIdempotencyKey } from './publishing.ts';
import { buildTrainedPromptBlock, resolveEffectiveTrainingProfile } from './training.ts';
import { runContentQualityGate } from './qualityGate.ts';
import { reclaimExpiredWorkerLeases } from './workerQueue.ts';
import { getChannelLocalDayStartIso, getLocalDatePartsInTimezone, parseHHMM } from './timezone.ts';
import {
  checkConnectivity,
  classifyPublishError,
  getRuntimeState,
  setAutomationState,
  type AutomationState,
  type ConnectivitySnapshot,
} from './connectivity.ts';
import { discoverNicheTrends } from './research.ts';
import { dispatchDailyReportForOwner } from './reports.ts';

let workerPaused = false;
let workerActive = false;

export function isSchedulerPaused(): boolean {
  return workerPaused;
}

export function setSchedulerPaused(paused: boolean): void {
  workerPaused = paused;
}

export function getAutomationRuntimeControl(db: Database.Database): AutomationState {
  try {
    return getRuntimeState(db).automation_state;
  } catch {
    return workerPaused ? 'paused' : 'running';
  }
}

export function setAutomationRuntimeControl(
  db: Database.Database,
  state: AutomationState,
  note?: string | null,
): AutomationState {
  const updated = setAutomationState(db, state, note);
  workerPaused = state !== 'running';
  return updated.automation_state;
}

function normalizeRenderFormatMode(raw?: string | null): 'shorts' | 'long_form' | 'storyteller' {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'long_video' || v === 'long_form') return 'long_form';
  if (v === 'storyteller') return 'storyteller';
  return 'shorts';
}

export function isWithinChannelPublishWindow(channel: {
  timezone: string;
  publish_window_start: string;
  publish_window_end: string;
  schedule_timer_time?: string;
}, nowDate: Date = new Date()): boolean {
  try {
    const localParts = getLocalDatePartsInTimezone(nowDate, channel.timezone || 'UTC');
    const hhmm = localParts.hhmm;
    const start = channel.publish_window_start || '00:00';
    const end = channel.publish_window_end || '23:59';
    const withinWindow = start <= end ? hhmm >= start && hhmm <= end : hhmm >= start || hhmm <= end;
    if (!withinWindow) return false;
    const timer = String(channel.schedule_timer_time || '').trim();
    if (timer && /^\d{2}:\d{2}$/.test(timer)) {
      const target = parseHHMM(timer, 0, 0);
      const curMin = localParts.hour * 60 + localParts.minute;
      const targetMin = target.hours * 60 + target.minutes;
      if (start <= end && targetMin >= parseHHMM(start, 0, 0).hours * 60 + parseHHMM(start, 0, 0).minutes && targetMin <= parseHHMM(end, 23, 59).hours * 60 + parseHHMM(end, 23, 59).minutes) {
        return curMin >= targetMin;
      }
    }
    return true;
  } catch {
    return true;
  }
}

function updateProjectBuildParts(
  db: Database.Database,
  contentId: number,
  ownerUid: string,
  patch: Partial<BuildPartsMap>,
  extraColumns: Record<string, unknown> = {},
): void {
  if (!db.open) return;
  const row = db
    .prepare('SELECT build_parts_json FROM content_projects WHERE id = ? AND owner_uid = ?')
    .get(contentId, ownerUid) as { build_parts_json?: string } | undefined;
  if (!row) return;
  const merged = mergeBuildParts(row.build_parts_json, patch);
  const cols = ['build_parts_json = ?', 'updated_at = ?'];
  const vals: unknown[] = [JSON.stringify(merged), nowIso()];
  for (const [k, v] of Object.entries(extraColumns)) {
    cols.push(`${k} = ?`);
    vals.push(v);
  }
  vals.push(contentId, ownerUid);
  db.prepare(`UPDATE content_projects SET ${cols.join(', ')} WHERE id = ? AND owner_uid = ?`).run(...vals);
}

export function promoteStalledLocalWorkerJobsForCloudChannels(db: Database.Database, channelId?: number): number {
  const now = nowIso();
  const res = channelId
    ? db
        .prepare(
          `UPDATE publishing_jobs
           SET execution_target = 'cloud',
               stage = 'queued_render',
               error = NULL,
               next_retry_at = NULL,
               updated_at = ?
           WHERE channel_id = ?
             AND status IN ('pending', 'scheduled')
             AND stage = 'awaiting_local_worker'
             AND EXISTS (
               SELECT 1 FROM channels c
               WHERE c.id = publishing_jobs.channel_id AND c.execution_preference = 'cloud'
             )`,
        )
        .run(now, channelId)
    : db
        .prepare(
          `UPDATE publishing_jobs
           SET execution_target = 'cloud',
               stage = 'queued_render',
               error = NULL,
               next_retry_at = NULL,
               updated_at = ?
           WHERE status IN ('pending', 'scheduled')
             AND stage = 'awaiting_local_worker'
             AND EXISTS (
               SELECT 1 FROM channels c
               WHERE c.id = publishing_jobs.channel_id AND c.execution_preference = 'cloud'
             )`,
        )
        .run(now);
  return res.changes;
}

export function recoverInterruptedJobs(db: Database.Database): number {
  const now = nowIso();
  const running = db
    .prepare(
      "SELECT id, owner_uid, channel_id, job_type, status, history_json FROM publishing_jobs WHERE status IN ('running', 'generating', 'rendering', 'uploading')",
    )
    .all() as Array<{
    id: number;
    owner_uid: string;
    channel_id: number;
    job_type: string;
    status: string;
    history_json: string;
  }>;

  for (const job of running) {
    const history = JSON.parse(job.history_json || '[]') as Array<{ at: string; event: string }>;
    const isPublish = job.job_type.startsWith('publish_') || job.status === 'uploading';
    // Interrupted uploads move to needs_review so we NEVER blind-duplicate a post after a crash/restart.
    const nextStatus = isPublish ? 'needs_review' : 'pending';
    const stage = isPublish ? 'interrupted_upload_review' : 'recovered_after_restart';
    const errorMsg = isPublish
      ? 'Server restarted while uploading was in progress. Verify platform status before retrying to avoid duplicate uploads.'
      : null;
    const reason = isPublish
      ? 'Interrupted during upload; manual/API verification required before retry'
      : `Resumed from interrupted ${job.status} state after restart`;

    history.push({ at: now, event: `Recovered after restart (${job.status} -> ${nextStatus}).` });

    db.prepare(
      `UPDATE publishing_jobs
       SET status = ?, stage = ?, error = COALESCE(?, error), status_reason = ?,
           history_json = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextStatus, stage, errorMsg, reason, JSON.stringify(history.slice(-30)), now, job.id);

    addOwnerLog(db, job.owner_uid, 'scheduler', `Recovered interrupted job #${job.id} (${job.status} -> ${nextStatus})`, job.channel_id, 'WARN');
  }

  // Restore any already-rendered project erroneously marked 'failed' only because an upload/publish failed
  const restored = db
    .prepare(
      `UPDATE content_projects
       SET status = 'ready', updated_at = ?
       WHERE status = 'failed'
         AND (rendered_path IS NOT NULL OR staged_video_url IS NOT NULL)
         AND NOT EXISTS (
           SELECT 1 FROM publishing_jobs pj
           WHERE pj.content_id = content_projects.id
             AND pj.job_type IN ('generate', 'render')
             AND pj.status = 'failed'
         )`,
    )
    .run(now);

  const orphanedReadyReset = db
    .prepare(
      `UPDATE content_projects
       SET status = 'draft', updated_at = ?
       WHERE status = 'ready'
         AND rendered_path IS NULL
         AND staged_video_url IS NULL`,
    )
    .run(now);

  db.prepare(
    `UPDATE agent_runs SET status = 'failed', error = 'Interrupted by server restart', completed_at = ?
     WHERE status = 'running'`,
  ).run(now);

  const requeuedSchemaBugJobs = db
    .prepare(
      `UPDATE publishing_jobs
       SET status = 'pending', error = NULL, next_retry_at = NULL, stage = 'queued_render', updated_at = ?
       WHERE status IN ('pending', 'scheduled', 'failed')
         AND job_type IN ('generate', 'render')
         AND (error LIKE '%no such column: format_mode%' OR error LIKE '%no such column: target_executor%')`,
    )
    .run(now);

  const promotedToCloud = promoteStalledLocalWorkerJobsForCloudChannels(db);

  return running.length + restored.changes + orphanedReadyReset.changes + requeuedSchemaBugJobs.changes + promotedToCloud;
}

export function resumeWaitingForInternetJobs(
  db: Database.Database,
  snapshot: ConnectivitySnapshot,
): { resumed: number; skippedAuth: number; remainingOffline: number } {
  if (!db.open || !snapshot.internet_online) {
    const waitingCount = (
      db.prepare("SELECT COUNT(*) as c FROM publishing_jobs WHERE status = 'waiting_for_internet'").get() as { c: number }
    ).c;
    return { resumed: 0, skippedAuth: 0, remainingOffline: waitingCount };
  }

  const now = nowIso();
  const waiting = db
    .prepare(
      `SELECT id, owner_uid, channel_id, content_id, job_type, original_scheduled_at, scheduled_at, history_json
       FROM publishing_jobs
       WHERE status = 'waiting_for_internet'
       ORDER BY COALESCE(original_scheduled_at, scheduled_at, created_at) ASC`,
    )
    .all() as Array<{
    id: number;
    owner_uid: string;
    channel_id: number;
    content_id: number | null;
    job_type: string;
    original_scheduled_at: string | null;
    scheduled_at: string | null;
    history_json: string;
  }>;

  let resumed = 0;
  let skippedAuth = 0;
  let remainingOffline = 0;

  for (const job of waiting) {
    const platform = job.job_type === 'publish_youtube' ? 'youtube' : job.job_type === 'publish_instagram' ? 'instagram' : null;
    if (platform === 'youtube' && snapshot.youtube_api_status !== 'available') {
      remainingOffline += 1;
      continue;
    }
    if (platform === 'instagram' && snapshot.instagram_api_status !== 'available') {
      remainingOffline += 1;
      continue;
    }

    if (platform) {
      const oauth = db
        .prepare('SELECT connected FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
        .get(job.channel_id, job.owner_uid) as { connected: number } | undefined;
      if (!oauth?.connected) {
        db.prepare(
          `UPDATE publishing_jobs
           SET status = 'needs_review', stage = 'oauth_required', is_permanent_error = 1,
               last_error_code = 'AUTH_MISSING',
               error = 'Reconnect this channel via OAuth before publishing.',
               status_reason = 'Internet recovered, but channel OAuth account is disconnected.',
               updated_at = ?
           WHERE id = ?`,
        ).run(now, job.id);
        skippedAuth += 1;
        continue;
      }
    }

    const history = JSON.parse(job.history_json || '[]') as Array<{ at: string; event: string }>;
    const isPublish = job.job_type.startsWith('publish_');
    const nextStatus = isPublish ? 'scheduled' : 'pending';
    history.push({ at: now, event: `Internet & platform API recovered; requeued (${nextStatus}) while preserving original_scheduled_at.` });

    db.prepare(
      `UPDATE publishing_jobs
       SET status = ?, stage = 'recovered_online_queued',
           original_scheduled_at = COALESCE(original_scheduled_at, scheduled_at),
           network_blocked_at = NULL, next_retry_at = NULL,
           status_reason = ?,
           history_json = ?, updated_at = ?
       WHERE id = ? AND status = 'waiting_for_internet'`,
    ).run(
      nextStatus,
      isPublish ? 'Internet & platform API available; queued for publish.' : 'Internet recovered; resumed in build queue.',
      JSON.stringify(history.slice(-30)),
      now,
      job.id,
    );
    addOwnerLog(db, job.owner_uid, 'connectivity', `Job #${job.id} resumed from waiting_for_internet -> ${nextStatus}`, job.channel_id);
    resumed += 1;
  }

  return { resumed, skippedAuth, remainingOffline };
}

export async function checkConnectivityAndResume(
  db: Database.Database,
  options: { force?: boolean; ollamaUrl?: string; fetchFn?: typeof fetch } = {},
): Promise<{ snapshot: ConnectivitySnapshot; recovery: { resumed: number; skippedAuth: number; remainingOffline: number } }> {
  const snapshot = await checkConnectivity(db, {
    force: options.force,
    ollamaUrl: options.ollamaUrl,
    fetchFn: options.fetchFn,
  });
  const recovery = snapshot.internet_online
    ? resumeWaitingForInternetJobs(db, snapshot)
    : {
        resumed: 0,
        skippedAuth: 0,
        remainingOffline: (
          db.prepare("SELECT COUNT(*) as c FROM publishing_jobs WHERE status = 'waiting_for_internet'").get() as { c: number }
        ).c,
      };
  return { snapshot, recovery };
}

export interface ProcessJobOptions {
  fetchFn?: typeof fetch;
  connectivityOverride?: {
    internet_online: boolean;
    youtube_api_status?: 'available' | 'unavailable' | 'degraded' | 'unknown';
    instagram_api_status?: 'available' | 'unavailable' | 'degraded' | 'unknown';
  };
}

export async function processNextPendingJob(
  db: Database.Database,
  chainNext = true,
  options: ProcessJobOptions = {},
): Promise<boolean> {
  if (workerPaused || workerActive || !db.open) return false;
  if (getAutomationRuntimeControl(db) !== 'running') return false;
  workerActive = true;

  try {
    reclaimExpiredWorkerLeases(db);
    promoteStalledLocalWorkerJobsForCloudChannels(db);
    const now = nowIso();
    const candidates = db
      .prepare(
        `SELECT * FROM publishing_jobs
         WHERE status IN ('pending', 'scheduled')
           AND COALESCE(stage, '') != 'awaiting_local_worker'
           AND (scheduled_at IS NULL OR scheduled_at <= ?)
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY
           COALESCE(priority, 100) ASC,
           CASE
             WHEN job_type IN ('generate', 'retry_script') THEN 0
             WHEN job_type IN ('retry_voiceover', 'retry_subtitles', 'retry_thumbnail', 'retry_video', 'render') THEN 1
             ELSE 2
           END ASC,
           COALESCE(scheduled_at, created_at) ASC,
           created_at ASC
         LIMIT 25`,
      )
      .all(now, now) as Array<{
      id: number;
      owner_uid: string;
      channel_id: number;
      content_id: number | null;
      job_type: string;
      attempts: number;
      max_attempts: number;
      logs_json: string;
      history_json: string;
      payload_json?: string;
    }>;

    if (candidates.length === 0) return false;

    type ChannelSchedulerRow = {
      id: number;
      name: string;
      platform: 'youtube' | 'instagram';
      niche_id: number;
      language: string;
      audience: string;
      style: string;
      content_kind?: string;
      tone: string;
      duration_seconds: number;
      timezone: string;
      publish_window_start: string;
      publish_window_end: string;
      schedule_timer_time?: string;
      posts_per_day: number;
      automation_mode: string;
      agent_auto_approve?: number;
      approval_required?: number;
      publishing_mode?: string;
      training_profile_id?: number | null;
      content_format?: string;
      execution_preference?: string;
      default_privacy_status?: string;
      ai_model_override?: string;
    };

    const isJobRunnable = (
      cand: (typeof candidates)[number],
    ):
      | { ok: true; channel: ChannelSchedulerRow }
      | { ok: false; missingChannel?: boolean; oauthRequired?: boolean; unapprovedDraft?: boolean; offlineBlocked?: string; alreadyPublished?: string } => {
      const ch = db
        .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
        .get(cand.channel_id, cand.owner_uid) as ChannelSchedulerRow | undefined;
      if (!ch) return { ok: false, missingChannel: true };

      const userSettings = getOrInitUserSettings(db, cand.owner_uid) as ReturnType<typeof getOrInitUserSettings> & {
        emergency_stop?: number;
      };
      if (userSettings.emergency_stop === 1) {
        return { ok: false };
      }

      if (cand.job_type.startsWith('publish_')) {
        if (cand.content_id) {
          const projCheck = db
            .prepare('SELECT approval_status FROM content_projects WHERE id = ? AND owner_uid = ?')
            .get(cand.content_id, cand.owner_uid) as { approval_status?: string } | undefined;
          if (!projCheck || projCheck.approval_status !== 'approved') {
            return { ok: false, unapprovedDraft: true };
          }
          const platformKey = cand.job_type === 'publish_youtube' ? 'youtube' : 'instagram';
          const alreadyPub = db
            .prepare(
              'SELECT platform_post_id, platform_url FROM published_posts WHERE owner_uid = ? AND channel_id = ? AND content_id = ? AND platform = ?',
            )
            .get(cand.owner_uid, ch.id, cand.content_id, platformKey) as
            | { platform_post_id: string; platform_url: string }
            | undefined;
          if (alreadyPub?.platform_post_id) {
            return { ok: false, alreadyPublished: alreadyPub.platform_url || alreadyPub.platform_post_id };
          }
        }
        const oauthAcc = db
          .prepare('SELECT connected FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
          .get(ch.id, cand.owner_uid) as { connected: number } | undefined;
        if (!oauthAcc?.connected) {
          return { ok: false, oauthRequired: true };
        }
        if (!userSettings.automation_enabled || userSettings.simulation_mode) {
          const holdReason = userSettings.simulation_mode
            ? 'Paused: Simulation Mode is ON (disable Simulation Mode in Settings to publish live).'
            : 'Paused: Global automation is OFF (enable automation in Settings to publish live).';
          db.prepare("UPDATE publishing_jobs SET status_reason = ?, updated_at = ? WHERE id = ? AND COALESCE(status_reason, '') != ?").run(
            holdReason,
            nowIso(),
            cand.id,
            holdReason,
          );
          return { ok: false };
        }
        const conn = options.connectivityOverride ?? (() => {
          try {
            const rt = getRuntimeState(db);
            if (!rt.last_connectivity_check_at) return null;
            const ageMs = Date.now() - Date.parse(rt.last_connectivity_check_at);
            if (!Number.isFinite(ageMs) || ageMs > 5 * 60_000) return null;
            return {
              internet_online: Boolean(rt.internet_online),
              youtube_api_status: rt.youtube_api_status,
              instagram_api_status: rt.instagram_api_status,
            };
          } catch {
            return null;
          }
        })();
        if (conn) {
          if (!conn.internet_online) {
            return { ok: false, offlineBlocked: 'Internet is offline; waiting to publish.' };
          }
          if (cand.job_type === 'publish_youtube' && conn.youtube_api_status && conn.youtube_api_status !== 'available') {
            return { ok: false, offlineBlocked: `YouTube API is ${conn.youtube_api_status}; waiting to publish.` };
          }
          if (cand.job_type === 'publish_instagram' && conn.instagram_api_status && conn.instagram_api_status !== 'available') {
            return { ok: false, offlineBlocked: `Instagram Graph API is ${conn.instagram_api_status}; waiting to publish.` };
          }
        }
        if (!isWithinChannelPublishWindow(ch)) {
          const winReason = `Waiting for channel publish window (${ch.publish_window_start}–${ch.publish_window_end} ${ch.timezone || 'UTC'}).`;
          db.prepare("UPDATE publishing_jobs SET status_reason = ?, updated_at = ? WHERE id = ? AND COALESCE(status_reason, '') != ?").run(
            winReason,
            nowIso(),
            cand.id,
            winReason,
          );
          return { ok: false };
        }
        const localDayStartIso = getChannelLocalDayStartIso(ch.timezone || 'UTC');
        const countToday = (
          db
            .prepare(
              'SELECT COUNT(*) as cnt FROM published_posts WHERE owner_uid = ? AND channel_id = ? AND published_at >= ?',
            )
            .get(cand.owner_uid, ch.id, localDayStartIso) as { cnt: number }
        ).cnt;
        if (countToday >= ch.posts_per_day) {
          return { ok: false };
        }
      }
      return { ok: true, channel: ch };
    };

    let job: (typeof candidates)[number] | null = null;
    let channel: ChannelSchedulerRow | null = null;
    for (const cand of candidates) {
      const check = isJobRunnable(cand);
      if (check.ok) {
        job = cand;
        channel = check.channel;
        break;
      } else if ('missingChannel' in check && check.missingChannel) {
        db.prepare(
          "UPDATE publishing_jobs SET status = 'failed', is_permanent_error = 1, last_error_code = 'MISSING_CHANNEL', error = 'Channel no longer exists', status_reason = 'Channel deleted', updated_at = ? WHERE id = ?",
        ).run(nowIso(), cand.id);
        return true;
      } else if ('alreadyPublished' in check && check.alreadyPublished) {
        db.prepare(
          "UPDATE publishing_jobs SET status = 'published', stage = 'deduplicated_existing', progress = 100, status_reason = 'Already published; duplicate upload skipped.', platform_url = COALESCE(platform_url, ?), external_post_url = COALESCE(external_post_url, ?), updated_at = ? WHERE id = ?",
        ).run(check.alreadyPublished, check.alreadyPublished, nowIso(), cand.id);
        return true;
      } else if ('unapprovedDraft' in check && check.unapprovedDraft) {
        db.prepare(
          "UPDATE publishing_jobs SET status = 'needs_review', stage = 'approval_required', status_reason = 'Blocked auto-publish: draft is not approved.', updated_at = ? WHERE id = ?",
        ).run(nowIso(), cand.id);
        addOwnerLog(db, cand.owner_uid, 'scheduler', `Publish job #${cand.id} held in needs_review: content is not approved.`, cand.channel_id, 'WARN');
        return true;
      } else if ('oauthRequired' in check && check.oauthRequired) {
        db.prepare(
          "UPDATE publishing_jobs SET status = 'needs_review', stage = 'oauth_required', is_permanent_error = 1, last_error_code = 'AUTH_MISSING', error = 'Connect this channel via OAuth before publishing.', status_reason = 'Channel OAuth disconnected; reconnect required.', updated_at = ? WHERE id = ?",
        ).run(nowIso(), cand.id);
        addOwnerLog(db, cand.owner_uid, 'scheduler', `Publish job #${cand.id} moved to needs_review: connect OAuth in Channels first.`, cand.channel_id, 'WARN');
        return true;
      } else if ('offlineBlocked' in check && check.offlineBlocked) {
        const tsOff = nowIso();
        db.prepare(
          `UPDATE publishing_jobs
           SET status = 'waiting_for_internet',
               stage = 'waiting_for_internet',
               original_scheduled_at = COALESCE(original_scheduled_at, scheduled_at),
               network_blocked_at = COALESCE(network_blocked_at, ?),
               status_reason = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(tsOff, check.offlineBlocked, tsOff, cand.id);
        addOwnerLog(db, cand.owner_uid, 'connectivity', `Publish job #${cand.id} queued in waiting_for_internet: ${check.offlineBlocked}`, cand.channel_id, 'WARN');
        return true;
      }
    }

    if (!job || !channel) return false;

    const activeStatus =
      job.job_type === 'generate' || job.job_type === 'retry_script'
        ? 'generating'
        : job.job_type === 'render' ||
            job.job_type === 'retry_video' ||
            job.job_type === 'retry_voiceover' ||
            job.job_type === 'retry_subtitles' ||
            job.job_type === 'retry_thumbnail'
          ? 'rendering'
          : job.job_type.startsWith('publish_')
            ? 'uploading'
            : 'running';

    const history = JSON.parse(job.history_json || '[]') as Array<{ at: string; event: string }>;
    history.push({ at: now, event: `Worker picked up ${job.job_type} -> ${activeStatus} (attempt ${job.attempts + 1})` });
    const claimResult = db
      .prepare(
        `UPDATE publishing_jobs
         SET status = ?, stage = ?, attempts = attempts + 1,
             original_scheduled_at = COALESCE(original_scheduled_at, scheduled_at),
             history_json = ?, updated_at = ?
         WHERE id = ? AND status IN ('pending', 'scheduled')`,
      )
      .run(activeStatus, job.job_type, JSON.stringify(history.slice(-30)), now, job.id);
    if (claimResult.changes === 0) return false;

    try {
      if ((job.job_type === 'generate' || job.job_type === 'retry_script') && job.content_id) {
        const project = db
          .prepare('SELECT * FROM content_projects WHERE id = ? AND owner_uid = ?')
          .get(job.content_id, job.owner_uid) as
          | {
              id: number;
              topic: string;
              language: string;
              duration_seconds: number;
              tone: string;
              trend_id: number | null;
              provider_name: string;
              model_id: string;
              auto_render: number;
              auto_publish: number;
              approval_status: string;
              status: string;
              production_brief_json?: string;
              training_profile_id?: number | null;
            }
          | undefined;
        if (!project) throw new Error('Draft record missing');
        if (project.status === 'canceled') {
          db.prepare("UPDATE publishing_jobs SET status = 'canceled', stage = 'canceled', updated_at = ? WHERE id = ?").run(nowIso(), job.id);
          return true;
        }

        const niche = db.prepare('SELECT name FROM niches WHERE id = ?').get(channel.niche_id) as { name: string } | undefined;
        const trend = project.trend_id
          ? (db
              .prepare('SELECT * FROM trends WHERE id = ? AND owner_uid = ?')
              .get(project.trend_id, job.owner_uid) as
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

        let brief: { audience?: string; cta?: string; angle?: string; content_kind?: string } = {};
        try {
          brief = JSON.parse(project.production_brief_json || '{}');
        } catch {
          brief = {};
        }

        const userSettings = getOrInitUserSettings(db, job.owner_uid);
        const trainingProfile = resolveEffectiveTrainingProfile(db, job.owner_uid, {
          channelId: channel.id,
          explicitProfileId: project.training_profile_id ?? channel.training_profile_id,
        });
        const trainedContext = buildTrainedPromptBlock(trainingProfile);
        const effectiveRoutingMode = String(userSettings.routing_mode || 'intelligent');
        const providerName: 'gemini' | 'ollama' =
          config.enableLegacyOllama &&
          (effectiveRoutingMode === 'ollama_only' || effectiveRoutingMode === 'ollama_preferred')
            ? 'ollama'
            : !config.enableLegacyOllama
              ? 'gemini'
              : ((project.provider_name || userSettings.llm_provider || 'gemini') as 'gemini' | 'ollama');
        const fallbackGeminiModel = (userSettings.gemini_model || getDefaultGeminiModel()).trim();
        const effectiveOllamaModel =
          channel.ai_model_override?.trim() ||
          (providerName === 'ollama' && trainingProfile?.ollama_custom_model
            ? trainingProfile.ollama_custom_model
            : userSettings.ollama_model);

        const projectFormatMode = normalizeRenderFormatMode(
          (project as { content_format?: string }).content_format || channel.content_format,
        );
        const draftInput = {
          platform: channel.platform,
          formatMode: projectFormatMode,
          niche: niche?.name || 'General',
          topic: project.topic,
          language: project.language,
          audience: brief.audience || channel.audience,
          durationSeconds: project.duration_seconds || channel.duration_seconds,
          tone: project.tone || channel.tone,
          style: brief.content_kind || channel.content_kind || channel.style,
          cta: brief.cta,
          angle: brief.angle,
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

        const generated =
          projectFormatMode === 'long_form'
            ? await generateLongFormVideoDraft({
                input: draftInput,
                primaryProvider: providerName,
                routingMode: effectiveRoutingMode,
                geminiModel: fallbackGeminiModel,
                ollamaUrl: userSettings.ollama_url,
                ollamaModel: effectiveOllamaModel,
                allowCloudFallback: effectiveRoutingMode !== 'ollama_only' && Boolean(userSettings.cloud_fallback_enabled ?? 1),
                allowLocalFallback: effectiveRoutingMode !== 'gemini_only' && Boolean(userSettings.local_fallback_enabled ?? 1),
                timeoutMs: Number(userSettings.ollama_timeout_ms || 45000),
                freeTierOnly: Boolean(userSettings.free_tier_only),
              })
            : await generateDraftWithProviderFallback({
                input: draftInput,
                primaryProvider: providerName,
                routingMode: effectiveRoutingMode,
                geminiModel: fallbackGeminiModel,
                ollamaUrl: userSettings.ollama_url,
                ollamaModel: effectiveOllamaModel,
                allowCloudFallback: effectiveRoutingMode !== 'ollama_only' && Boolean(userSettings.cloud_fallback_enabled ?? 1),
                allowLocalFallback: effectiveRoutingMode !== 'gemini_only' && Boolean(userSettings.local_fallback_enabled ?? 1),
                modelOverride:
                  channel.ai_model_override?.trim() ||
                  project.model_id ||
                  (providerName === 'gemini' ? fallbackGeminiModel : effectiveOllamaModel || undefined),
                freeTierOnly: Boolean(userSettings.free_tier_only),
              });

        recordUsageEntry(db, {
          ownerUid: job.owner_uid,
          provider: generated.provider,
          model: generated.model,
          operation: `generate_${projectFormatMode}`,
          units: Math.max(100, generated.script.length),
        });

        const ts = nowIso();
        const fullAutoAllowed =
          String(channel.publishing_mode || 'review') === 'full_auto' &&
          Number(channel.approval_required ?? 1) === 0;
        const shouldAutoApprove = Boolean(fullAutoAllowed && (!trend || trend.verified));
        const nextApproval = shouldAutoApprove ? 'approved' : 'pending_review';
        const nextAutoPublish = fullAutoAllowed ? 1 : 0;

        const chaptersJson =
          'chapters' in generated && Array.isArray((generated as { chapters?: unknown[] }).chapters)
            ? JSON.stringify((generated as { chapters?: unknown[] }).chapters)
            : '[]';

        db.prepare(
          `UPDATE content_projects
           SET title = ?, hook = ?, script = ?, description = ?, hashtags_json = ?,
               scenes_json = ?, chapters_json = ?, claims_to_check_json = ?, source_urls_json = ?,
               sourced_facts_json = ?, creative_suggestions_json = ?,
               provider_name = ?, model_id = ?, status = 'draft',
               approval_status = ?, approved_at = CASE WHEN ? = 'approved' THEN COALESCE(approved_at, ?) ELSE approved_at END,
               approved_by = CASE WHEN ? = 'approved' THEN COALESCE(approved_by, 'agent_full_auto') ELSE approved_by END,
               auto_publish = ?, updated_at = ?
           WHERE id = ? AND owner_uid = ?`,
        ).run(
          generated.title,
          generated.hook,
          generated.script,
          generated.description,
          JSON.stringify(generated.hashtags),
          JSON.stringify(generated.suggested_scenes),
          chaptersJson,
          JSON.stringify(generated.claims_to_check),
          JSON.stringify(generated.cited_source_urls),
          JSON.stringify(generated.sourced_facts),
          JSON.stringify(generated.creative_suggestions),
          generated.provider,
          generated.model,
          nextApproval,
          nextApproval,
          ts,
          nextApproval,
          nextAutoPublish,
          ts,
          project.id,
          job.owner_uid,
        );

        updateProjectBuildParts(
          db,
          project.id,
          job.owner_uid,
          { script: { status: 'ready', provider: `${generated.provider}:${generated.model}`, updated_at: ts } },
        );

        db.prepare("UPDATE publishing_jobs SET status = 'ready', stage = ?, progress = 100, error = NULL, status_reason = 'Script ready', next_retry_at = NULL, updated_at = ? WHERE id = ?").run(
          shouldAutoApprove ? 'auto_approved' : 'review_required',
          ts,
          job.id,
        );
        addOwnerLog(db, job.owner_uid, 'pipeline', `Structured draft #${project.id} generated (${generated.provider}:${generated.model}).`, channel.id);

        if (job.job_type === 'generate' && project.auto_render === 1) {
          db.prepare(
            `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, idempotency_key, created_at, updated_at)
             VALUES (?, ?, ?, 'render', 'pending', 'queued_render', 0, ?, ?, ?)`,
          ).run(
            job.owner_uid,
            channel.id,
            project.id,
            createDeterministicIdempotencyKey({
              ownerUid: job.owner_uid,
              channelId: channel.id,
              contentId: project.id,
              platform: channel.platform,
              jobType: 'render',
              scheduledSlot: 'auto',
            }),
            ts,
            ts,
          );
        }
      } else if ((job.job_type === 'render' || job.job_type === 'retry_video') && job.content_id) {
        const asset = db
          .prepare("SELECT * FROM media_assets WHERE channel_id = ? AND owner_uid = ? AND asset_type = 'video' ORDER BY created_at DESC LIMIT 1")
          .get(channel.id, job.owner_uid) as { path: string } | undefined;

        const project = db
          .prepare(
            'SELECT title, hook, topic, tone, duration_seconds, script, scenes_json, production_brief_json, include_narration, subtitle_style, auto_publish, approval_status, scheduled_publish_at, staged_video_url, status, training_profile_id, presenter_mode, content_format, aspect_ratio FROM content_projects WHERE id = ? AND owner_uid = ?',
          )
          .get(job.content_id, job.owner_uid) as
          | {
              title: string;
              hook: string;
              topic: string;
              tone: string;
              duration_seconds: number;
              script: string;
              scenes_json: string;
              production_brief_json?: string;
              include_narration: number;
              subtitle_style?: string;
              auto_publish: number;
              approval_status: string;
              scheduled_publish_at: string | null;
              staged_video_url: string | null;
              status: string;
              training_profile_id?: number | null;
              presenter_mode?: string;
              content_format?: string;
              aspect_ratio?: string;
            }
          | undefined;
        if (!project) throw new Error('Content project not found for rendering.');
        if (project.status === 'canceled') {
          db.prepare("UPDATE publishing_jobs SET status = 'canceled', stage = 'canceled', updated_at = ? WHERE id = ?").run(nowIso(), job.id);
          return true;
        }

        // If channel explicitly routes renders to local Windows worker AND a worker device is registered, keep queued for worker lease!
        if (channel.execution_preference === 'local_worker') {
          const workerCount = (
            db
              .prepare("SELECT COUNT(*) as c FROM worker_devices WHERE owner_uid = ? AND status != 'revoked'")
              .get(job.owner_uid) as { c: number }
          ).c;
          if (workerCount > 0) {
            db.prepare(
              "UPDATE publishing_jobs SET status = 'pending', execution_target = 'local_worker', stage = 'awaiting_local_worker', error = NULL, updated_at = ? WHERE id = ?",
            ).run(nowIso(), job.id);
            db.prepare("UPDATE content_projects SET status = 'queued', updated_at = ? WHERE id = ? AND owner_uid = ?").run(
              nowIso(),
              job.content_id,
              job.owner_uid,
            );
            addOwnerLog(db, job.owner_uid, 'scheduler', `Queued render job #${job.id} for Windows local worker.`, channel.id);
            return true;
          }
        }

        db.prepare("UPDATE content_projects SET status = 'rendering', updated_at = ? WHERE id = ? AND owner_uid = ?").run(
          nowIso(),
          job.content_id,
          job.owner_uid,
        );

        const userSettings = getOrInitUserSettings(db, job.owner_uid);
        const trainingProfile = resolveEffectiveTrainingProfile(db, job.owner_uid, {
          channelId: channel.id,
          explicitProfileId: project.training_profile_id ?? channel.training_profile_id,
        });
        const presenterMode = (
          ['auto', 'character_only', 'photo_first'].includes(String(project.presenter_mode || ''))
            ? project.presenter_mode
            : userSettings.presenter_mode || 'auto'
        ) as 'auto' | 'character_only' | 'photo_first';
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
        let campaignStyle = channel.content_kind || channel.style || 'Educational Explainer';
        try {
          const briefParsed = JSON.parse(project.production_brief_json || '{}') as { content_kind?: string };
          if (briefParsed.content_kind) campaignStyle = briefParsed.content_kind;
        } catch {
          // keep channel default
        }

        const effectiveFormatMode = normalizeRenderFormatMode(project.content_format || channel.content_format);
        const effectiveAspectRatio = ((project.aspect_ratio === '16:9' || project.aspect_ratio === '9:16'
          ? project.aspect_ratio
          : effectiveFormatMode === 'long_form'
            ? '16:9'
            : '9:16') as '9:16' | '16:9');

        const jobPayload = (() => {
          try {
            return JSON.parse(String(job.payload_json || '{}')) as {
              reuse_narration?: boolean;
              tts_provider?: string;
              allow_offline_tts?: boolean;
            };
          } catch {
            return {};
          }
        })();

        const effectiveTtsProvider =
          jobPayload.tts_provider && jobPayload.tts_provider !== 'auto'
            ? jobPayload.tts_provider
            : userSettings.tts_provider;

        const renderRes = await runPersistentRenderJob(db, {
          jobId: job.id,
          ownerUid: job.owner_uid,
          channelId: channel.id,
          contentId: job.content_id,
          assetPath: asset?.path || null,
          durationSeconds: project.duration_seconds || channel.duration_seconds,
          formatMode: effectiveFormatMode,
          aspectRatio: effectiveAspectRatio,
          includeNarration: Boolean(project.include_narration),
          ttsProvider: effectiveTtsProvider,
          ttsVoice: userSettings.tts_voice,
          ttsEffect: userSettings.tts_effect,
          presenterMode,
          characterDesign: trainingProfile?.character_design,
          tone: project.tone || channel.tone,
          campaignStyle,
          subtitleStyle: project.subtitle_style || 'Bold',
          title: project.title,
          hook: project.hook,
          topic: project.topic,
          scriptText: project.script,
          suggestedScenes,
          reuseExistingNarration: jobPayload.reuse_narration !== false,
          allowOfflineTtsFallback: jobPayload.allow_offline_tts !== false,
          onPartUpdate: (upd) => {
            const extra: Record<string, unknown> = {};
            if (upd.narrationPath !== undefined) extra.narration_path = upd.narrationPath;
            if (upd.narrationStatus !== undefined) extra.narration_status = upd.narrationStatus;
            if (upd.narrationError !== undefined) extra.narration_error = upd.narrationError;
            if (upd.narrationProvider !== undefined) extra.narration_provider = upd.narrationProvider;
            if (upd.subtitlePath !== undefined && upd.subtitlePath) extra.subtitle_path = upd.subtitlePath;
            if (upd.thumbnailPath !== undefined && upd.thumbnailPath) extra.thumbnail_path = upd.thumbnailPath;
            updateProjectBuildParts(db, job.content_id!, job.owner_uid, upd.buildParts || {}, extra);
          },
        });

        const ts = nowIso();
        updateProjectBuildParts(
          db,
          job.content_id,
          job.owner_uid,
          {
            ...renderRes.buildParts,
            video: { status: 'ready', provider: renderRes.encoder, updated_at: ts },
          },
          {
            rendered_path: renderRes.outputPath,
            subtitle_path: renderRes.subtitlePath,
            thumbnail_path: renderRes.thumbnailPath,
            narration_path: renderRes.narrationPath,
            narration_status: renderRes.narrationStatus,
            narration_error: renderRes.narrationError,
            narration_provider: renderRes.narrationProvider,
            video_status: 'ready',
            video_error: null,
            aspect_ratio: effectiveAspectRatio,
            render_encoder: renderRes.encoder,
            status: 'ready',
          },
        );
        const finalStage =
          renderRes.narrationStatus === 'failed'
            ? 'rendered_voiceover_failed'
            : renderRes.narrationStatus === 'offline_fallback'
              ? 'rendered_offline_voice'
              : 'rendered';
        const finalReason =
          renderRes.narrationStatus === 'failed'
            ? `Video built, but voiceover failed (${(renderRes.narrationError || 'TTS error').slice(0, 120)}). Click Retry Voiceover to attach audio.`
            : renderRes.narrationStatus === 'offline_fallback'
              ? `Video ready using free offline voice (${renderRes.narrationProvider}). Retry Voiceover online for studio voice.`
              : 'Video, captions, and thumbnail built successfully.';
        db.prepare(
          "UPDATE publishing_jobs SET status = 'ready', stage = ?, progress = 100, error = NULL, status_reason = ?, next_retry_at = NULL, updated_at = ? WHERE id = ?",
        ).run(finalStage, finalReason, ts, job.id);

        await runContentQualityGate(db, job.owner_uid, job.content_id, { persist: true, notifyOnFail: true });

        const oauthAccount = db
          .prepare('SELECT connected FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
          .get(channel.id, job.owner_uid) as { connected: number } | undefined;
        const fullAutoAllowedForPublish =
          String(channel.publishing_mode || 'review') === 'full_auto' &&
          Number(channel.approval_required ?? 1) === 0;
        const autoPublishWanted =
          fullAutoAllowedForPublish &&
          Boolean(oauthAccount?.connected) &&
          Boolean(userSettings.automation_enabled) &&
          !userSettings.simulation_mode;
        if (autoPublishWanted && project.approval_status === 'approved') {
          if (channel.platform === 'youtube') {
            db.prepare(
              `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
               VALUES (?, ?, ?, 'publish_youtube', 'scheduled', 'awaiting_publish_window', 0, ?, ?, ?, ?)`,
            ).run(
              job.owner_uid,
              channel.id,
              job.content_id,
              project.scheduled_publish_at || ts,
              createDeterministicIdempotencyKey({
                ownerUid: job.owner_uid,
                channelId: channel.id,
                contentId: job.content_id,
                platform: 'youtube',
                jobType: 'publish_youtube',
                scheduledSlot: project.scheduled_publish_at || 'auto',
              }),
              ts,
              ts,
            );
          } else if (channel.platform === 'instagram' && (project.staged_video_url || config.mediaStorageProvider === 's3')) {
            db.prepare(
              `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
               VALUES (?, ?, ?, 'publish_instagram', 'scheduled', 'awaiting_publish_window', 0, ?, ?, ?, ?)`,
            ).run(
              job.owner_uid,
              channel.id,
              job.content_id,
              project.scheduled_publish_at || ts,
              createDeterministicIdempotencyKey({
                ownerUid: job.owner_uid,
                channelId: channel.id,
                contentId: job.content_id,
                platform: 'instagram',
                jobType: 'publish_instagram',
                scheduledSlot: project.scheduled_publish_at || 'auto',
              }),
              ts,
              ts,
            );
          }
        }
      } else if (job.job_type === 'retry_voiceover' && job.content_id) {
        const project = db
          .prepare('SELECT id, channel_id, title, hook, topic, tone, duration_seconds, script, scenes_json, rendered_path, status FROM content_projects WHERE id = ? AND owner_uid = ?')
          .get(job.content_id, job.owner_uid) as
          | {
              id: number;
              channel_id: number;
              title: string;
              hook: string;
              topic: string;
              tone: string;
              duration_seconds: number;
              script: string;
              scenes_json: string;
              rendered_path: string | null;
              status: string;
            }
          | undefined;
        if (!project) throw new Error('Content project not found for voiceover retry.');

        const jobPayload = (() => {
          try {
            return JSON.parse(String(job.payload_json || '{}')) as {
              tts_provider?: string;
              allow_offline_tts?: boolean;
              rebuild_video_if_missing?: boolean;
            };
          } catch {
            return {};
          }
        })();
        const userSettings = getOrInitUserSettings(db, job.owner_uid);
        const rawTts =
          jobPayload.tts_provider && jobPayload.tts_provider !== 'auto'
            ? jobPayload.tts_provider
            : userSettings.tts_provider || (config.geminiApiKey ? 'gemini' : 'local');
        const effectiveTts = rawTts === 'none' ? (config.geminiApiKey ? 'gemini' : 'local') : rawTts;

        const suggestedScenes = (() => {
          try {
            return JSON.parse(project.scenes_json || '[]');
          } catch {
            return [];
          }
        })();
        const spokenText = buildSpokenNarrationScript({
          hook: project.hook,
          scriptText: project.script,
          suggestedScenes,
        });
        if (!spokenText) {
          throw new Error('Cannot synthesize voiceover: script is empty. Retry Script first.');
        }

        const prelimSegments = extractCaptionSegments({
          duration: project.duration_seconds || channel.duration_seconds || 35,
          title: project.title,
          hook: project.hook,
          scriptText: project.script,
          suggestedScenes,
        });
        const leadSeg = prelimSegments[0];
        const styleTone = resolveTtsStyleTone(leadSeg?.emotion, leadSeg?.voiceStyle, project.tone || channel.tone);
        const narrationPath = getOwnerNarrationPath(job.owner_uid, channel.id, project.id);

        db.prepare("UPDATE publishing_jobs SET progress = 25, stage = 'synthesizing_voiceover', updated_at = ? WHERE id = ?").run(nowIso(), job.id);
        const synthRes = await generateOptionalNarration(spokenText, narrationPath, effectiveTts, {
          voiceName: userSettings.tts_voice,
          styleTone,
          allowOfflineFallback: jobPayload.allow_offline_tts !== false,
        });
        const audioDur = await probeMediaDuration(narrationPath);
        const ts = nowIso();
        const narrationStatus = synthRes.offlineFallback ? 'offline_fallback' : 'ready';
        const narrationNote = synthRes.offlineFallback
          ? `Cloud TTS unavailable; used free offline voice (${synthRes.providerUsed}).`
          : null;

        updateProjectBuildParts(
          db,
          project.id,
          job.owner_uid,
          {
            voiceover: {
              status: narrationStatus,
              provider: synthRes.providerUsed,
              error: narrationNote,
              updated_at: ts,
            },
          },
          {
            narration_path: narrationPath,
            narration_status: narrationStatus,
            narration_error: narrationNote,
            narration_provider: synthRes.providerUsed,
            include_narration: 1,
          },
        );

        let stageResult = synthRes.offlineFallback ? 'voiceover_offline_ready' : 'voiceover_ready';
        let statusReason = `Voiceover ready (${audioDur ? `${audioDur}s` : 'probed'}) via ${synthRes.providerUsed}.`;

        if (project.rendered_path) {
          try {
            db.prepare("UPDATE publishing_jobs SET progress = 75, stage = 'remuxing_audio', updated_at = ? WHERE id = ?").run(ts, job.id);
            await remuxNarrationIntoVideo({
              videoPath: project.rendered_path,
              narrationPath,
              ttsEffect: userSettings.tts_effect,
            });
            updateProjectBuildParts(
              db,
              project.id,
              job.owner_uid,
              { video: { status: 'ready', provider: 'remux_copy', updated_at: nowIso() } },
              { video_status: 'ready', video_error: null, status: 'ready' },
            );
            stageResult = synthRes.offlineFallback ? 'voiceover_offline_remuxed' : 'voiceover_remuxed';
            statusReason = `Voiceover rebuilt (${synthRes.providerUsed}) & attached to existing MP4.`;
          } catch (remuxErr) {
            statusReason = `Voiceover saved (${synthRes.providerUsed}), but remux failed (${remuxErr instanceof Error ? remuxErr.message : String(remuxErr)}). Queueing Retry Video Build.`;
            db.prepare(
              `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, payload_json, idempotency_key, created_at, updated_at)
               VALUES (?, ?, ?, 'retry_video', 'pending', 'queued_retry_video', 0, ?, ?, ?, ?)`,
            ).run(
              job.owner_uid,
              channel.id,
              project.id,
              JSON.stringify({ reuse_narration: true }),
              createDeterministicIdempotencyKey({ ownerUid: job.owner_uid, channelId: channel.id, contentId: project.id, platform: channel.platform, jobType: 'retry_video', scheduledSlot: String(Date.now()) }),
              ts,
              ts,
            );
          }
        } else if (jobPayload.rebuild_video_if_missing !== false) {
          db.prepare(
            `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, payload_json, idempotency_key, created_at, updated_at)
             VALUES (?, ?, ?, 'retry_video', 'pending', 'queued_retry_video', 0, ?, ?, ?, ?)`,
          ).run(
            job.owner_uid,
            channel.id,
            project.id,
            JSON.stringify({ reuse_narration: true }),
            createDeterministicIdempotencyKey({ ownerUid: job.owner_uid, channelId: channel.id, contentId: project.id, platform: channel.platform, jobType: 'retry_video', scheduledSlot: String(Date.now()) }),
            ts,
            ts,
          );
          statusReason += ' Queued Retry Video Build automatically.';
        }

        db.prepare(
          "UPDATE publishing_jobs SET status = 'ready', stage = ?, progress = 100, error = NULL, status_reason = ?, next_retry_at = NULL, updated_at = ? WHERE id = ?",
        ).run(stageResult, statusReason, nowIso(), job.id);
        addOwnerLog(db, job.owner_uid, 'pipeline', `Job #${job.id} (${stageResult}): ${statusReason}`, channel.id);
      } else if (job.job_type === 'retry_subtitles' && job.content_id) {
        const project = db
          .prepare('SELECT id, title, hook, duration_seconds, script, scenes_json FROM content_projects WHERE id = ? AND owner_uid = ?')
          .get(job.content_id, job.owner_uid) as
          | { id: number; title: string; hook: string; duration_seconds: number; script: string; scenes_json: string }
          | undefined;
        if (!project) throw new Error('Content project not found for subtitles retry.');
        const suggestedScenes = (() => {
          try {
            return JSON.parse(project.scenes_json || '[]');
          } catch {
            return [];
          }
        })();
        const outMp4 = getOwnerExportPath(job.owner_uid, channel.id, project.id);
        const srtPath = outMp4.replace(/\.mp4$/, '.srt');
        const srt = buildSrtSubtitles({
          duration: project.duration_seconds || channel.duration_seconds || 35,
          title: project.title,
          hook: project.hook,
          scriptText: project.script,
          suggestedScenes,
        });
        const fsMod = await import('node:fs');
        fsMod.writeFileSync(srtPath, srt, 'utf8');
        const ts = nowIso();
        updateProjectBuildParts(
          db,
          project.id,
          job.owner_uid,
          { subtitles: { status: 'ready', updated_at: ts } },
          { subtitle_path: srtPath },
        );
        db.prepare("UPDATE publishing_jobs SET status = 'ready', stage = 'subtitles_ready', progress = 100, error = NULL, status_reason = 'Captions (.srt) regenerated.', updated_at = ? WHERE id = ?").run(ts, job.id);
      } else if (job.job_type === 'retry_thumbnail' && job.content_id) {
        const project = db
          .prepare('SELECT id, title, topic, aspect_ratio, content_format, training_profile_id FROM content_projects WHERE id = ? AND owner_uid = ?')
          .get(job.content_id, job.owner_uid) as
          | { id: number; title: string; topic: string; aspect_ratio: string; content_format: string; training_profile_id?: number | null }
          | undefined;
        if (!project) throw new Error('Content project not found for thumbnail retry.');
        const trainingProfile = resolveEffectiveTrainingProfile(db, job.owner_uid, {
          channelId: channel.id,
          explicitProfileId: project.training_profile_id ?? channel.training_profile_id,
        });
        const outMp4 = getOwnerExportPath(job.owner_uid, channel.id, project.id);
        const thumbPath = outMp4.replace(/\.mp4$/, '.thumb.png');
        const aspect: '9:16' | '16:9' = project.aspect_ratio === '16:9' ? '16:9' : '9:16';
        generateVideoThumbnailPng({
          outputPath: thumbPath,
          title: project.title || project.topic || 'Featured Video',
          kicker: project.content_format === 'long_form' || project.content_format === 'long_video' ? 'FULL BREAKDOWN' : channel.content_kind || channel.style || 'Featured',
          campaignStyle: channel.content_kind || channel.style,
          design: trainingProfile?.character_design,
          aspectRatio: aspect,
        });
        const ts = nowIso();
        updateProjectBuildParts(
          db,
          project.id,
          job.owner_uid,
          { thumbnail: { status: 'ready', updated_at: ts } },
          { thumbnail_path: thumbPath },
        );
        db.prepare("UPDATE publishing_jobs SET status = 'ready', stage = 'thumbnail_ready', progress = 100, error = NULL, status_reason = 'Thumbnail regenerated.', updated_at = ? WHERE id = ?").run(ts, job.id);
      } else if (job.job_type === 'publish_youtube' && job.content_id) {
        const configuredPrivacy = (['public', 'unlisted', 'private'].includes(String(channel.default_privacy_status))
          ? String(channel.default_privacy_status)
          : 'private') as 'public' | 'unlisted' | 'private';

        const pubRes = await publishToYouTube(
          db,
          job.owner_uid,
          job.content_id,
          {
            confirmLive: true,
            privacyStatus: configuredPrivacy,
            uploadSubtitles: true,
            uploadThumbnail: true,
          },
          options.fetchFn || fetch,
        );
        db.prepare(
          `UPDATE publishing_jobs
           SET status = 'published', stage = 'published', progress = 100,
               external_post_id = COALESCE(?, external_post_id),
               external_post_url = COALESCE(?, external_post_url),
               network_blocked_at = NULL, error = NULL, last_error_code = NULL,
               is_permanent_error = 0, status_reason = 'Published to YouTube', updated_at = ?
           WHERE id = ?`,
        ).run(
          'video_id' in pubRes ? pubRes.video_id : null,
          'video_url' in pubRes ? pubRes.video_url : null,
          nowIso(),
          job.id,
        );
      } else if (job.job_type === 'publish_instagram' && job.content_id) {
        const pubRes = await publishToInstagramReel(
          db,
          job.owner_uid,
          job.content_id,
          {
            confirmLive: true,
            includeSubtitlesInCaption: true,
          },
          options.fetchFn || fetch,
        );
        db.prepare(
          `UPDATE publishing_jobs
           SET status = 'published', stage = 'published', progress = 100,
               external_post_id = COALESCE(?, external_post_id),
               external_post_url = COALESCE(?, external_post_url),
               network_blocked_at = NULL, error = NULL, last_error_code = NULL,
               is_permanent_error = 0, status_reason = 'Published to Instagram Reels', updated_at = ?
           WHERE id = ?`,
        ).run(
          'media_id' in pubRes ? pubRes.media_id : null,
          'permalink' in pubRes ? pubRes.permalink : null,
          nowIso(),
          job.id,
        );
      }
      return true;
    } catch (err) {
      if (!db.open) return false;
      const classified = classifyPublishError(err);
      const nextAttempts = job.attempts + 1;
      const ts = nowIso();

      if (classified.kind === 'duplicate') {
        db.prepare(
          `UPDATE publishing_jobs
           SET status = 'needs_review', stage = 'duplicate_blocked', last_error_code = ?,
               is_permanent_error = 1, error = ?, status_reason = 'Duplicate upload prevented', updated_at = ?
           WHERE id = ?`,
        ).run(classified.code, classified.message.slice(0, 800), ts, job.id);
        addOwnerLog(db, job.owner_uid, 'scheduler', `Job #${job.id} blocked duplicate upload: ${classified.message}`, channel.id, 'WARN');
        return true;
      }

      if (
        (job.job_type.startsWith('publish_') || job.job_type === 'generate' || job.job_type === 'retry_script' || job.job_type === 'retry_voiceover') &&
        classified.shouldWaitForInternet
      ) {
        const backoffSeconds = Math.min(3600, 30 * Math.pow(2, nextAttempts));
        const nextRetryAt = new Date(Date.now() + backoffSeconds * 1000).toISOString();
        const waitReason = job.job_type.startsWith('publish_')
          ? 'Network unavailable during publish; preserved for automatic retry on reconnect.'
          : job.job_type === 'retry_voiceover'
            ? 'Offline during voiceover generation; queued in offline queue to retry automatically when internet returns.'
            : 'Offline during AI script generation; queued in offline queue to retry when internet or Ollama is available.';
        db.prepare(
          `UPDATE publishing_jobs
           SET status = 'waiting_for_internet',
               stage = 'waiting_for_internet',
               original_scheduled_at = COALESCE(original_scheduled_at, scheduled_at),
               network_blocked_at = COALESCE(network_blocked_at, ?),
               last_error_code = ?,
               is_permanent_error = 0,
               error = ?,
               status_reason = ?,
               next_retry_at = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(ts, classified.code, classified.message.slice(0, 800), waitReason, nextRetryAt, ts, job.id);
        if (job.content_id && job.job_type === 'retry_voiceover') {
          updateProjectBuildParts(
            db,
            job.content_id,
            job.owner_uid,
            { voiceover: { status: 'failed', error: classified.message.slice(0, 300), updated_at: ts } },
            { narration_status: 'failed', narration_error: classified.message.slice(0, 400) },
          );
        }
        addOwnerLog(db, job.owner_uid, 'connectivity', `Job #${job.id} (${job.job_type}) moved to waiting_for_internet: ${classified.message}`, channel.id, 'WARN');
        return true;
      }

      if (classified.shouldMoveToReview || !classified.retryable) {
        db.prepare(
          `UPDATE publishing_jobs
           SET status = 'needs_review',
               stage = CASE WHEN ? = 'permanent_auth' THEN 'oauth_required' ELSE 'needs_review' END,
               last_error_code = ?,
               is_permanent_error = 1,
               error = ?,
               status_reason = ?,
               next_retry_at = NULL,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          classified.kind,
          classified.code,
          classified.message.slice(0, 800),
          classified.kind === 'permanent_auth'
            ? 'Permanent auth error; automatic retries stopped. Reconnect account.'
            : 'Permanent error; review required before retry.',
          ts,
          job.id,
        );
        createNotification(db, {
          ownerUid: job.owner_uid,
          channelId: channel.id,
          contentId: job.content_id ?? undefined,
          severity: 'warning',
          category: 'publishing',
          title: `Job #${job.id} needs review (${classified.code})`,
          message: classified.message.slice(0, 400),
        });
        addOwnerLog(db, job.owner_uid, 'scheduler', `Job #${job.id} moved to needs_review (${classified.code}): ${classified.message}`, channel.id, 'ERROR');
        return true;
      }

      const canRetry = nextAttempts < job.max_attempts && !/canceled/i.test(classified.message);
      const backoffSeconds = Math.min(3600, 30 * Math.pow(2, nextAttempts));
      const nextRetryAt = canRetry ? new Date(Date.now() + backoffSeconds * 1000).toISOString() : null;
      db.prepare(
        `UPDATE publishing_jobs
         SET status = ?, last_error_code = ?, is_permanent_error = 0,
             error = ?, status_reason = ?, next_retry_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        canRetry ? 'pending' : 'failed',
        classified.code,
        classified.message.slice(0, 800),
        canRetry ? `Retry scheduled in ${backoffSeconds}s (${classified.code})` : `Exhausted ${job.max_attempts} retries (${classified.code})`,
        nextRetryAt,
        ts,
        job.id,
      );
      if (job.content_id) {
        const projInfo = db
          .prepare('SELECT rendered_path, staged_video_url FROM content_projects WHERE id = ? AND owner_uid = ?')
          .get(job.content_id, job.owner_uid) as { rendered_path: string | null; staged_video_url: string | null } | undefined;
        const hasVideoAlready = Boolean(projInfo?.rendered_path || projInfo?.staged_video_url);

        if (job.job_type === 'retry_voiceover') {
          updateProjectBuildParts(
            db,
            job.content_id,
            job.owner_uid,
            { voiceover: { status: 'failed', error: classified.message.slice(0, 400), updated_at: ts } },
            { narration_status: 'failed', narration_error: classified.message.slice(0, 500) },
          );
        } else if (job.job_type === 'render' || job.job_type === 'retry_video') {
          updateProjectBuildParts(
            db,
            job.content_id,
            job.owner_uid,
            { video: { status: 'failed', error: classified.message.slice(0, 400), updated_at: ts } },
            {
              video_status: 'failed',
              video_error: classified.message.slice(0, 500),
              ...(!canRetry && !hasVideoAlready ? { status: 'failed' } : {}),
            },
          );
        } else if (job.job_type === 'generate' || job.job_type === 'retry_script') {
          updateProjectBuildParts(
            db,
            job.content_id,
            job.owner_uid,
            { script: { status: 'failed', error: classified.message.slice(0, 400), updated_at: ts } },
            !canRetry && !hasVideoAlready ? { status: 'failed' } : {},
          );
        } else if (job.job_type === 'retry_subtitles') {
          updateProjectBuildParts(db, job.content_id, job.owner_uid, {
            subtitles: { status: 'failed', error: classified.message.slice(0, 400), updated_at: ts },
          });
        } else if (job.job_type === 'retry_thumbnail') {
          updateProjectBuildParts(db, job.content_id, job.owner_uid, {
            thumbnail: { status: 'failed', error: classified.message.slice(0, 400), updated_at: ts },
          });
        } else if (!canRetry && !job.job_type.startsWith('publish_') && !hasVideoAlready) {
          db.prepare("UPDATE content_projects SET status = 'failed', updated_at = ? WHERE id = ?").run(ts, job.content_id);
        }
      }
      addOwnerLog(db, job.owner_uid, 'scheduler', `Job #${job.id} error (${classified.code}): ${classified.message}`, channel.id, 'ERROR');
      return true;
    }
  } finally {
    workerActive = false;
    if (chainNext && !workerPaused && db.open && getAutomationRuntimeControl(db) === 'running') {
      const nowCheck = nowIso();
      const hasMore = db
        .prepare(
          `SELECT 1 FROM publishing_jobs
           WHERE status IN ('pending', 'scheduled')
             AND COALESCE(stage, '') != 'awaiting_local_worker'
             AND job_type IN ('generate', 'render', 'retry_script', 'retry_voiceover', 'retry_video', 'retry_subtitles', 'retry_thumbnail')
             AND (scheduled_at IS NULL OR scheduled_at <= ?)
             AND (next_retry_at IS NULL OR next_retry_at <= ?)
           LIMIT 1`,
        )
        .get(nowCheck, nowCheck);
      if (hasMore) {
        setImmediate(() => {
          if (!workerPaused && db.open) {
            void processNextPendingJob(db, true);
          }
        });
      }
    }
  }
}

export interface DailyWorkflowResult {
  started_at: string;
  internet_online: boolean;
  ollama_online: boolean;
  channels_processed: number;
  trends_discovered: number;
  drafts_queued: number;
  waiting_for_internet_resumed: number;
  report_status: string | null;
  channel_summaries: Array<{
    channel_id: number;
    channel_name: string;
    platform: string;
    action: string;
    trends_found: number;
    draft_id: number | null;
    job_id: number | null;
  }>;
}

export async function runDailyWorkflowForOwner(
  db: Database.Database,
  ownerUid: string,
  options: {
    channelId?: number;
    includeReport?: boolean;
    fetchFn?: typeof fetch;
    connectivityOverride?: ConnectivitySnapshot;
  } = {},
): Promise<DailyWorkflowResult> {
  const startedAt = nowIso();
  const { snapshot, recovery } = options.connectivityOverride
    ? {
        snapshot: options.connectivityOverride,
        recovery: resumeWaitingForInternetJobs(db, options.connectivityOverride),
      }
    : await checkConnectivityAndResume(db, { force: true, fetchFn: options.fetchFn });

  const userSettings = getOrInitUserSettings(db, ownerUid);
  const channels = options.channelId
    ? (db
        .prepare('SELECT * FROM channels WHERE owner_uid = ? AND id = ? AND active = 1')
        .all(ownerUid, options.channelId) as Array<Record<string, unknown>>)
    : (db
        .prepare("SELECT * FROM channels WHERE owner_uid = ? AND active = 1 AND automation_mode != 'manual' ORDER BY id ASC")
        .all(ownerUid) as Array<Record<string, unknown>>);

  const channelSummaries: DailyWorkflowResult['channel_summaries'] = [];
  let totalTrends = 0;
  let totalDraftsQueued = 0;

  for (const ch of channels) {
    const chId = Number(ch.id);
    const chName = String(ch.name || `Channel ${chId}`);
    const platform = String(ch.platform || 'youtube');
    const tz = String(ch.timezone || userSettings.timezone || 'Asia/Kolkata');
    const postsPerDay = Math.max(1, Number(ch.posts_per_day || 1));
    const localDayStart = getChannelLocalDayStartIso(tz);
    const localDateKey = getLocalDatePartsInTimezone(new Date(), tz).dateKey;

    const existingToday = (
      db
        .prepare(
          `SELECT COUNT(*) as c FROM content_projects
           WHERE owner_uid = ? AND channel_id = ? AND created_at >= ? AND status != 'canceled'`,
        )
        .get(ownerUid, chId, localDayStart) as { c: number }
    ).c;

    if (existingToday >= postsPerDay) {
      channelSummaries.push({
        channel_id: chId,
        channel_name: chName,
        platform,
        action: `daily_target_met (${existingToday}/${postsPerDay})`,
        trends_found: 0,
        draft_id: null,
        job_id: null,
      });
      continue;
    }

    let trendsFound = 0;
    let selectedTrendId: number | null = null;
    let topic = String(ch.content_brief || ch.agent_goal || `${chName} daily ${platform} insight`).trim().slice(0, 160);

    if (snapshot.internet_online) {
      try {
        const niche = db.prepare('SELECT id, name FROM niches WHERE id = ?').get(Number(ch.niche_id)) as
          | { id: number; name: string }
          | undefined;
        if (niche) {
          const discovered = await discoverNicheTrends(
            db,
            ownerUid,
            niche.id,
            chId,
            typeof ch.preferred_feed_url === 'string' && ch.preferred_feed_url.trim()
              ? ch.preferred_feed_url.trim()
              : undefined,
          );
          trendsFound = discovered.discovered;
          totalTrends += trendsFound;
          const latestTrend = db
            .prepare(
              'SELECT id, source_title FROM trends WHERE owner_uid = ? AND niche_id = ? ORDER BY trend_score DESC, fetched_at DESC LIMIT 1',
            )
            .get(ownerUid, niche.id) as { id: number; source_title: string } | undefined;
          if (latestTrend?.id) {
            selectedTrendId = Number(latestTrend.id);
            topic = String(latestTrend.source_title || topic).slice(0, 160);
          }
        }
      } catch (err) {
        addOwnerLog(db, ownerUid, 'daily_workflow', `Online trend research skipped for ${chName}: ${err instanceof Error ? err.message : String(err)}`, chId, 'WARN');
      }
    }

    const canQueueLocalGen =
      String(userSettings.routing_mode || 'intelligent') === 'ollama_only'
        ? snapshot.ollama_online || Boolean(userSettings.ollama_url)
        : snapshot.internet_online || snapshot.ollama_online;

    if (!canQueueLocalGen) {
      channelSummaries.push({
        channel_id: chId,
        channel_name: chName,
        platform,
        action: 'deferred_no_ai_backend',
        trends_found: trendsFound,
        draft_id: null,
        job_id: null,
      });
      continue;
    }

    const ts = nowIso();
    const tenantId = String(ch.tenant_id || '');
    const provider =
      config.enableLegacyOllama &&
      (String(userSettings.routing_mode || '') === 'ollama_only' ||
        String(userSettings.routing_mode || '') === 'ollama_preferred')
        ? 'ollama'
        : !config.enableLegacyOllama
          ? 'gemini'
          : String(userSettings.llm_provider || 'gemini');
    const modelId =
      provider === 'ollama'
        ? String(ch.ai_model_override || userSettings.ollama_model || config.ollamaModel || 'qwen3:8b')
        : String(userSettings.gemini_model || getDefaultGeminiModel());

    const projInfo = db
      .prepare(
        `INSERT INTO content_projects (
           tenant_id, owner_uid, channel_id, trend_id, topic, title, language, duration_seconds,
           tone, subtitle_style, content_format, aspect_ratio, provider_name, model_id,
           auto_render, auto_publish, approval_status, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'pending_review', 'draft', ?, ?)`,
      )
      .run(
        tenantId,
        ownerUid,
        chId,
        selectedTrendId,
        topic,
        topic.slice(0, 120),
        String(ch.language || 'English'),
        Math.max(15, Number(ch.duration_seconds || 45)),
        String(ch.tone || 'Engaging'),
        String(ch.subtitle_style || 'Bold'),
        String(ch.content_format || 'short'),
        String(ch.content_format || '').toLowerCase().includes('long') ? '16:9' : '9:16',
        provider,
        modelId,
        ts,
        ts,
      );
    const draftId = Number(projInfo.lastInsertRowid);
    const idemKey = createDeterministicIdempotencyKey({
      ownerUid,
      channelId: chId,
      contentId: draftId,
      platform,
      jobType: 'generate',
      scheduledSlot: localDateKey,
    });
    const jobInfo = db
      .prepare(
        `INSERT OR IGNORE INTO publishing_jobs (
           tenant_id, owner_uid, channel_id, content_id, job_type, status, stage,
           progress, scheduled_at, original_scheduled_at, idempotency_key, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'generate', 'pending', 'daily_workflow_queued', 0, ?, ?, ?, ?, ?)`,
      )
      .run(tenantId, ownerUid, chId, draftId, ts, ts, idemKey, ts, ts);
    const jobId = Number(jobInfo.lastInsertRowid || 0) || null;
    totalDraftsQueued += 1;

    channelSummaries.push({
      channel_id: chId,
      channel_name: chName,
      platform,
      action: snapshot.internet_online ? 'queued_online_research_and_draft' : 'queued_offline_local_draft',
      trends_found: trendsFound,
      draft_id: draftId,
      job_id: jobId,
    });
  }

  let reportStatus: string | null = null;
  if (options.includeReport !== false) {
    try {
      const rep = await dispatchDailyReportForOwner(db, {
        ownerUid,
        timezone: userSettings.timezone || 'Asia/Kolkata',
        fetchFn: options.fetchFn,
      });
      reportStatus = rep.status;
    } catch (err) {
      reportStatus = `failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  db.prepare('UPDATE system_runtime_state SET last_daily_workflow_at = ?, updated_at = ? WHERE id = 1').run(
    nowIso(),
    nowIso(),
  );
  addOwnerLog(
    db,
    ownerUid,
    'daily_workflow',
    `Daily workflow finished: ${channelSummaries.length} channel(s), ${totalDraftsQueued} draft job(s) queued, ${recovery.resumed} offline job(s) resumed.`,
  );

  return {
    started_at: startedAt,
    internet_online: snapshot.internet_online,
    ollama_online: snapshot.ollama_online,
    channels_processed: channelSummaries.length,
    trends_discovered: totalTrends,
    drafts_queued: totalDraftsQueued,
    waiting_for_internet_resumed: recovery.resumed,
    report_status: reportStatus,
    channel_summaries: channelSummaries,
  };
}
