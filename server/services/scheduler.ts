import type Database from 'better-sqlite3';
import { addOwnerLog, getOrInitUserSettings, nowIso } from '../db.ts';
import { createLlmProvider } from './llm.ts';
import { runPersistentRenderJob } from './media.ts';
import { publishToInstagramReel, publishToYouTube, createDeterministicIdempotencyKey } from './publishing.ts';

let workerPaused = false;
let workerActive = false;

export function isSchedulerPaused(): boolean {
  return workerPaused;
}

export function setSchedulerPaused(paused: boolean): void {
  workerPaused = paused;
}

export function isWithinChannelPublishWindow(channel: {
  timezone: string;
  publish_window_start: string;
  publish_window_end: string;
}, nowDate: Date = new Date()): boolean {
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: channel.timezone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const hhmm = fmt.format(nowDate);
    const start = channel.publish_window_start || '00:00';
    const end = channel.publish_window_end || '23:59';
    if (start <= end) {
      return hhmm >= start && hhmm <= end;
    }
    return hhmm >= start || hhmm <= end;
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
  return running.length;
}

export async function processNextPendingJob(db: Database.Database, chainNext = true): Promise<boolean> {
  if (workerPaused || workerActive || !db.open) return false;
  workerActive = true;

  try {
    const now = nowIso();
    const job = db
      .prepare(
        `SELECT * FROM publishing_jobs
         WHERE status IN ('pending', 'scheduled')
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
         LIMIT 1`,
      )
      .get(now, now) as
      | {
          id: number;
          owner_uid: string;
          channel_id: number;
          content_id: number | null;
          job_type: string;
          attempts: number;
          max_attempts: number;
          logs_json: string;
          history_json: string;
        }
      | undefined;

    if (!job) return false;

    const channel = db
      .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
      .get(job.channel_id, job.owner_uid) as
      | {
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
          posts_per_day: number;
          automation_mode: string;
        }
      | undefined;

    if (!channel) {
      db.prepare("UPDATE publishing_jobs SET status = 'failed', error = 'Channel no longer exists', updated_at = ? WHERE id = ?").run(
        nowIso(),
        job.id,
      );
      return true;
    }

    // For automated scheduled publishing jobs, strictly enforce automation + approval + publishing window + daily quota
    if (job.job_type.startsWith('publish_')) {
      const userSettings = getOrInitUserSettings(db, job.owner_uid);
      if (!userSettings.automation_enabled || userSettings.simulation_mode) {
        return false;
      }
      if (!isWithinChannelPublishWindow(channel)) {
        return false;
      }
      const todayPrefix = now.slice(0, 10);
      const countToday = (
        db
          .prepare(
            "SELECT COUNT(*) as cnt FROM published_posts WHERE owner_uid = ? AND channel_id = ? AND published_at LIKE ?",
          )
          .get(job.owner_uid, channel.id, `${todayPrefix}%`) as { cnt: number }
      ).cnt;
      if (countToday >= channel.posts_per_day) {
        return false;
      }
    }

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
              approval_status: string;
              status: string;
              production_brief_json?: string;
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
        const providerName = (project.provider_name || userSettings.llm_provider || 'gemini') as 'gemini' | 'ollama';
        const provider = createLlmProvider(providerName, {
          geminiModel: userSettings.gemini_model,
          ollamaUrl: userSettings.ollama_url,
          ollamaModel: userSettings.ollama_model,
        });

        const generated = await provider.generateDraft(
          {
            platform: channel.platform,
            niche: niche?.name || 'General',
            topic: project.topic,
            language: project.language,
            audience: brief.audience || channel.audience,
            durationSeconds: project.duration_seconds || channel.duration_seconds,
            tone: project.tone || channel.tone,
            style: brief.content_kind || channel.content_kind || channel.style,
            cta: brief.cta,
            angle: brief.angle,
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
          project.model_id || undefined,
          { freeTierOnly: Boolean(userSettings.free_tier_only) },
        );

        const ts = nowIso();
        db.prepare(
          `UPDATE content_projects
           SET title = ?, hook = ?, script = ?, description = ?, hashtags_json = ?,
               scenes_json = ?, claims_to_check_json = ?, source_urls_json = ?,
               sourced_facts_json = ?, creative_suggestions_json = ?,
               provider_name = ?, model_id = ?, status = 'draft', approval_status = 'pending_review', updated_at = ?
           WHERE id = ? AND owner_uid = ?`,
        ).run(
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
          ts,
          project.id,
          job.owner_uid,
        );

        db.prepare("UPDATE publishing_jobs SET status = 'ready', stage = 'review_required', progress = 100, updated_at = ? WHERE id = ?").run(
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
            'SELECT title, hook, topic, tone, duration_seconds, script, scenes_json, include_narration, subtitle_style, auto_publish, approval_status, scheduled_publish_at, staged_video_url, status FROM content_projects WHERE id = ? AND owner_uid = ?',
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
              include_narration: number;
              subtitle_style?: string;
              auto_publish: number;
              approval_status: string;
              scheduled_publish_at: string | null;
              staged_video_url: string | null;
              status: string;
            }
          | undefined;
        if (!project) throw new Error('Content project not found for rendering.');
        if (project.status === 'canceled') {
          db.prepare("UPDATE publishing_jobs SET status = 'canceled', stage = 'canceled', updated_at = ? WHERE id = ?").run(nowIso(), job.id);
          return true;
        }
        db.prepare("UPDATE content_projects SET status = 'rendering', updated_at = ? WHERE id = ? AND owner_uid = ?").run(
          nowIso(),
          job.content_id,
          job.owner_uid,
        );

        const userSettings = getOrInitUserSettings(db, job.owner_uid);
        const suggestedScenes = JSON.parse(project.scenes_json || '[]') as Array<{
          timestamp_range?: string;
          visual_cue?: string;
          narration_line?: string;
          image_search_query?: string;
          visual_motif?: string;
        }>;

        const { outputPath, subtitlePath, encoder } = await runPersistentRenderJob(db, {
          jobId: job.id,
          ownerUid: job.owner_uid,
          channelId: channel.id,
          contentId: job.content_id,
          assetPath: asset?.path || null,
          durationSeconds: project.duration_seconds || channel.duration_seconds,
          includeNarration: Boolean(project.include_narration),
          ttsProvider: userSettings.tts_provider,
          ttsVoice: userSettings.tts_voice,
          tone: project.tone || channel.tone,
          subtitleStyle: project.subtitle_style || 'Bold',
          title: project.title,
          hook: project.hook,
          topic: project.topic,
          scriptText: project.script,
          suggestedScenes,
        });

        const ts = nowIso();
        db.prepare(
          "UPDATE content_projects SET rendered_path = ?, subtitle_path = ?, render_encoder = ?, status = 'ready', updated_at = ? WHERE id = ?",
        ).run(outputPath, subtitlePath, encoder, ts, job.content_id);
        db.prepare("UPDATE publishing_jobs SET status = 'ready', stage = 'rendered', progress = 100, updated_at = ? WHERE id = ?").run(
          ts,
          job.id,
        );

        if (
          project.auto_publish === 1 &&
          project.approval_status === 'approved' &&
          channel.platform === 'youtube'
        ) {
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
        }
      } else if (job.job_type === 'publish_youtube' && job.content_id) {
        await publishToYouTube(db, job.owner_uid, job.content_id, { confirmLive: true, privacyStatus: 'private' });
        db.prepare("UPDATE publishing_jobs SET status = 'published', stage = 'published', progress = 100, updated_at = ? WHERE id = ?").run(
          nowIso(),
          job.id,
        );
      } else if (job.job_type === 'publish_instagram' && job.content_id) {
        await publishToInstagramReel(db, job.owner_uid, job.content_id, { confirmLive: true });
        db.prepare("UPDATE publishing_jobs SET status = 'published', stage = 'published', progress = 100, updated_at = ? WHERE id = ?").run(
          nowIso(),
          job.id,
        );
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const nextAttempts = job.attempts + 1;
      const canRetry = nextAttempts < job.max_attempts && !/canceled/i.test(msg);
      const backoffSeconds = 30 * Math.pow(2, nextAttempts);
      const nextRetryAt = canRetry ? new Date(Date.now() + backoffSeconds * 1000).toISOString() : null;
      const ts = nowIso();
      db.prepare(
        `UPDATE publishing_jobs SET status = ?, error = ?, next_retry_at = ?, updated_at = ? WHERE id = ?`,
      ).run(canRetry ? 'pending' : 'failed', msg.slice(0, 800), nextRetryAt, ts, job.id);
      if (job.content_id && !canRetry) {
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
