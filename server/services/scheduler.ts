import type Database from 'better-sqlite3';
import { config } from '../config.ts';
import { addOwnerLog, getOrInitUserSettings, nowIso, recordUsageEntry } from '../db.ts';
import { generateDraftWithProviderFallback, generateLongFormVideoDraft } from './llm.ts';
import { runPersistentRenderJob } from './media.ts';
import { publishToInstagramReel, publishToYouTube, createDeterministicIdempotencyKey } from './publishing.ts';
import { buildTrainedPromptBlock, resolveEffectiveTrainingProfile } from './training.ts';
import { runContentQualityGate } from './qualityGate.ts';
import { reclaimExpiredWorkerLeases } from './workerQueue.ts';
import { getChannelLocalDayStartIso, getLocalDatePartsInTimezone, parseHHMM } from './timezone.ts';

let workerPaused = false;
let workerActive = false;

export function isSchedulerPaused(): boolean {
  return workerPaused;
}

export function setSchedulerPaused(paused: boolean): void {
  workerPaused = paused;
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

export function recoverInterruptedJobs(db: Database.Database): number {
  const now = nowIso();
  const running = db
    .prepare("SELECT id, owner_uid, channel_id, job_type, history_json FROM publishing_jobs WHERE status = 'running'")
    .all() as Array<{ id: number; owner_uid: string; channel_id: number; job_type: string; history_json: string }>;

  for (const job of running) {
    const history = JSON.parse(job.history_json || '[]') as Array<{ at: string; event: string }>;
    history.push({ at: now, event: 'Recovered after server restart; reset from interrupted running state.' });

    const nextStatus = job.job_type.startsWith('publish_') ? 'failed' : 'pending';
    const errorMsg =
      job.job_type.startsWith('publish_')
        ? 'Server restarted while publishing was in progress. Verify platform status and retry safely.'
        : null;

    db.prepare(
      'UPDATE publishing_jobs SET status = ?, error = COALESCE(?, error), history_json = ?, updated_at = ? WHERE id = ?',
    ).run(nextStatus, errorMsg, JSON.stringify(history.slice(-30)), now, job.id);

    addOwnerLog(db, job.owner_uid, 'scheduler', `Recovered interrupted job #${job.id} -> ${nextStatus}`, job.channel_id, 'WARN');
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
       WHERE status IN ('pending', 'failed')
         AND job_type IN ('generate', 'render')
         AND (error LIKE '%no such column: format_mode%' OR error LIKE '%no such column: target_executor%')`,
    )
    .run(now);

  return running.length + restored.changes + orphanedReadyReset.changes + requeuedSchemaBugJobs.changes;
}

export async function processNextPendingJob(db: Database.Database, chainNext = true): Promise<boolean> {
  if (workerPaused || workerActive || !db.open) return false;
  workerActive = true;

  try {
    reclaimExpiredWorkerLeases(db);
    const now = nowIso();
    const candidates = db
      .prepare(
        `SELECT * FROM publishing_jobs
         WHERE status IN ('pending', 'scheduled')
           AND COALESCE(stage, '') != 'awaiting_local_worker'
           AND (scheduled_at IS NULL OR scheduled_at <= ?)
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY
           CASE
             WHEN job_type = 'generate' THEN 0
             WHEN job_type = 'render' THEN 1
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
      training_profile_id?: number | null;
      content_format?: string;
      execution_preference?: string;
      default_privacy_status?: string;
    };

    const isJobRunnable = (
      cand: (typeof candidates)[number],
    ): { ok: true; channel: ChannelSchedulerRow } | { ok: false; missingChannel?: boolean; oauthRequired?: boolean } => {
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
        const oauthAcc = db
          .prepare('SELECT connected FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
          .get(ch.id, cand.owner_uid) as { connected: number } | undefined;
        if (!oauthAcc?.connected) {
          return { ok: false, oauthRequired: true };
        }
        if (!userSettings.automation_enabled || userSettings.simulation_mode) {
          return { ok: false };
        }
        if (!isWithinChannelPublishWindow(ch)) {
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
        db.prepare("UPDATE publishing_jobs SET status = 'failed', error = 'Channel no longer exists', updated_at = ? WHERE id = ?").run(
          nowIso(),
          cand.id,
        );
        return true;
      } else if ('oauthRequired' in check && check.oauthRequired) {
        db.prepare(
          "UPDATE publishing_jobs SET status = 'failed', stage = 'oauth_required', error = 'Connect this channel via OAuth before publishing.', updated_at = ? WHERE id = ?",
        ).run(nowIso(), cand.id);
        addOwnerLog(db, cand.owner_uid, 'scheduler', `Publish job #${cand.id} paused: connect OAuth in Channels first.`, cand.channel_id, 'WARN');
        return true;
      }
    }

    if (!job || !channel) return false;

    const history = JSON.parse(job.history_json || '[]') as Array<{ at: string; event: string }>;
    history.push({ at: now, event: `Worker picked up ${job.job_type} (attempt ${job.attempts + 1})` });
    db.prepare(
      "UPDATE publishing_jobs SET status = 'running', stage = ?, attempts = attempts + 1, history_json = ?, updated_at = ? WHERE id = ?",
    ).run(job.job_type, JSON.stringify(history.slice(-30)), now, job.id);

    try {
      if (job.job_type === 'generate' && job.content_id) {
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
        const providerName = (project.provider_name || userSettings.llm_provider || 'gemini') as 'gemini' | 'ollama';
        const fallbackGeminiModel = (userSettings.gemini_model || config.geminiModel || config.geminiAgentModel || 'gemini-4-hydrogen').trim();
        const effectiveOllamaModel =
          providerName === 'ollama' && trainingProfile?.ollama_custom_model
            ? trainingProfile.ollama_custom_model
            : userSettings.ollama_model;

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
                geminiModel: fallbackGeminiModel,
                ollamaUrl: userSettings.ollama_url,
                ollamaModel: effectiveOllamaModel,
                freeTierOnly: Boolean(userSettings.free_tier_only),
              })
            : await generateDraftWithProviderFallback({
                input: draftInput,
                primaryProvider: providerName,
                geminiModel: fallbackGeminiModel,
                ollamaUrl: userSettings.ollama_url,
                ollamaModel: effectiveOllamaModel,
                modelOverride: project.model_id || (providerName === 'gemini' ? fallbackGeminiModel : effectiveOllamaModel || undefined),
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
        const shouldAutoApprove =
          Boolean(channel.agent_auto_approve && (!trend || trend.verified)) || channel.automation_mode === 'auto';
        const nextApproval = shouldAutoApprove ? 'approved' : 'pending_review';
        const nextAutoPublish = project.auto_publish === 1 || channel.automation_mode === 'auto' ? 1 : 0;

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
          nextAutoPublish,
          ts,
          project.id,
          job.owner_uid,
        );

        db.prepare("UPDATE publishing_jobs SET status = 'ready', stage = ?, progress = 100, error = NULL, next_retry_at = NULL, updated_at = ? WHERE id = ?").run(
          shouldAutoApprove ? 'auto_approved' : 'review_required',
          ts,
          job.id,
        );
        addOwnerLog(db, job.owner_uid, 'pipeline', `Structured draft #${project.id} generated (${generated.provider}:${generated.model}).`, channel.id);

        if (project.auto_render === 1) {
          db.prepare(
            `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, idempotency_key, created_at, updated_at)
             VALUES (?, ?, ?, 'render', 'pending', 'queued_render', 0, ?, ?, ?)`,
          ).run(
            job.owner_uid,
            channel.id,
            project.id,
            createDeterministicIdempotencyKey(`auto-render-${project.id}`),
            ts,
            ts,
          );
        }
      } else if (job.job_type === 'render' && job.content_id) {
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

        const { outputPath, subtitlePath, thumbnailPath, encoder } = await runPersistentRenderJob(db, {
          jobId: job.id,
          ownerUid: job.owner_uid,
          channelId: channel.id,
          contentId: job.content_id,
          assetPath: asset?.path || null,
          durationSeconds: project.duration_seconds || channel.duration_seconds,
          formatMode: effectiveFormatMode,
          aspectRatio: effectiveAspectRatio,
          includeNarration: Boolean(project.include_narration),
          ttsProvider: userSettings.tts_provider,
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
        });

        const ts = nowIso();
        db.prepare(
          "UPDATE content_projects SET rendered_path = ?, subtitle_path = ?, thumbnail_path = ?, aspect_ratio = ?, render_encoder = ?, status = 'ready', updated_at = ? WHERE id = ?",
        ).run(outputPath, subtitlePath, thumbnailPath, effectiveAspectRatio, encoder, ts, job.content_id);
        db.prepare("UPDATE publishing_jobs SET status = 'ready', stage = 'rendered', progress = 100, error = NULL, next_retry_at = NULL, updated_at = ? WHERE id = ?").run(
          ts,
          job.id,
        );

        await runContentQualityGate(db, job.owner_uid, job.content_id, { persist: true, notifyOnFail: true });

        const oauthAccount = db
          .prepare('SELECT connected FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
          .get(channel.id, job.owner_uid) as { connected: number } | undefined;
        const autoPublishWanted =
          (project.auto_publish === 1 || channel.automation_mode === 'auto' || Boolean(channel.agent_auto_approve)) &&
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
              createDeterministicIdempotencyKey(`auto-pub-yt-${job.content_id}`),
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
              createDeterministicIdempotencyKey(`auto-pub-ig-${job.content_id}`),
              ts,
              ts,
            );
          }
        }
      } else if (job.job_type === 'publish_youtube' && job.content_id) {
        const configuredPrivacy = (['public', 'unlisted', 'private'].includes(String(channel.default_privacy_status))
          ? String(channel.default_privacy_status)
          : channel.automation_mode === 'auto' && channel.agent_auto_approve === 1
            ? 'public'
            : 'private') as 'public' | 'unlisted' | 'private';

        await publishToYouTube(db, job.owner_uid, job.content_id, {
          confirmLive: true,
          privacyStatus: configuredPrivacy,
          uploadSubtitles: true,
          uploadThumbnail: true,
        });
        db.prepare("UPDATE publishing_jobs SET status = 'published', stage = 'published', progress = 100, updated_at = ? WHERE id = ?").run(
          nowIso(),
          job.id,
        );
      } else if (job.job_type === 'publish_instagram' && job.content_id) {
        await publishToInstagramReel(db, job.owner_uid, job.content_id, {
          confirmLive: true,
          includeSubtitlesInCaption: true,
        });
        db.prepare("UPDATE publishing_jobs SET status = 'published', stage = 'published', progress = 100, updated_at = ? WHERE id = ?").run(
          nowIso(),
          job.id,
        );
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const nextAttempts = job.attempts + 1;
      const isPublishOauthMissing = job.job_type.startsWith('publish_') && /oauth|connect this/i.test(msg);
      const canRetry = !isPublishOauthMissing && nextAttempts < job.max_attempts && !/canceled/i.test(msg);
      const backoffSeconds = 30 * Math.pow(2, nextAttempts);
      const nextRetryAt = canRetry ? new Date(Date.now() + backoffSeconds * 1000).toISOString() : null;
      const ts = nowIso();
      db.prepare(
        `UPDATE publishing_jobs SET status = ?, stage = CASE WHEN ? THEN 'oauth_required' ELSE stage END, error = ?, next_retry_at = ?, updated_at = ? WHERE id = ?`,
      ).run(canRetry ? 'pending' : 'failed', isPublishOauthMissing ? 1 : 0, msg.slice(0, 800), nextRetryAt, ts, job.id);
      if (job.content_id && !canRetry && !job.job_type.startsWith('publish_')) {
        db.prepare("UPDATE content_projects SET status = 'failed', updated_at = ? WHERE id = ?").run(ts, job.content_id);
      }
      addOwnerLog(db, job.owner_uid, 'scheduler', `Job #${job.id} error: ${msg}`, channel.id, 'ERROR');
      return true;
    }
  } finally {
    workerActive = false;
    if (chainNext && !workerPaused && db.open) {
      const nowCheck = nowIso();
      const hasMore = db
        .prepare(
          `SELECT 1 FROM publishing_jobs
           WHERE status IN ('pending', 'scheduled')
             AND COALESCE(stage, '') != 'awaiting_local_worker'
             AND job_type IN ('generate', 'render')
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
