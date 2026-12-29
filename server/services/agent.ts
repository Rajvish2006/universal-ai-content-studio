import { GoogleGenAI, ThinkingLevel, Type, type Content, type FunctionDeclaration } from '@google/genai';
import type Database from 'better-sqlite3';
import { config, redactSecrets, validateOllamaUrl } from '../config.ts';
import { addOwnerLog, getOrInitUserSettings, nowIso } from '../db.ts';
import {
  buildGeminiFallbackChain,
  createLlmProvider,
  generateDraftWithProviderFallback,
  isPaidOnlyGeminiModel,
  OllamaProvider,
  ProviderError,
  selectBestScriptCandidate,
  type StructuredDraftOutput,
} from './llm.ts';
import {
  assertGeminiModelAllowed,
  assertGeminiQuotaAvailable,
  classifyGeminiApiError,
  createGeminiRequestId,
  extractGeminiUsageMetadata,
  GeminiGatewayError,
  getDefaultGeminiAgentModel,
  getGeminiClient,
  isGeminiFreeTierOnly,
  recordGeminiUsage,
  withGeminiRetry,
} from './geminiGateway.ts';
import { discoverNicheTrends, filterAndScoreTrendsForChannel } from './research.ts';
import { createDeterministicIdempotencyKey, publishToInstagramReel, publishToYouTube } from './publishing.ts';
import { fetchChannelAnalytics } from './analytics.ts';
import { cancelRenderJobProcess, synthesizeShortVoiceReply } from './media.ts';
import { buildTrainedPromptBlock, resolveEffectiveTrainingProfile } from './training.ts';
import { getChannelLocalDayStartIso } from './timezone.ts';

export interface AgentStepRecord {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  resultSummary: string;
  at: string;
}

export interface AgentRunResult {
  run_id: number;
  channel_id: number;
  provider: 'gemini' | 'ollama';
  model: string;
  status: 'completed' | 'failed';
  summary: string;
  steps: AgentStepRecord[];
  actions: string[];
  error?: string | null;
}

export interface AgentChatMessage {
  id: number;
  channel_id: number;
  role: 'user' | 'agent';
  text: string;
  actions: string[];
  steps: AgentStepRecord[];
  analytics: Record<string, unknown>;
  provider: string;
  model: string;
  created_at: string;
}

export interface AgentChatResult {
  channel_id: number;
  user_message: AgentChatMessage;
  agent_message: AgentChatMessage;
  reply: string;
  actions: string[];
  steps: AgentStepRecord[];
  analytics: Record<string, unknown> | null;
  provider: 'gemini' | 'ollama';
  model: string;
  audio_base64: string | null;
  audio_mime: string | null;
}

const CHANNEL_AGENT_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'audit_channel_state',
    description:
      'Inspect current channel configuration, OAuth connection, latest analytics, draft inventory, active render jobs, and upcoming publication schedule.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'fetch_live_analytics',
    description:
      'Fetch live YouTube or Instagram channel analytics (views, watch time, subscribers/followers, likes, reach) and derive clear content/schedule recommendations.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        days: { type: Type.INTEGER, description: 'Lookback window in days (7, 28, or 90)' },
      },
    },
  },
  {
    name: 'research_niche_trends',
    description:
      'Fetch live RSS & verified news topics tailored to the channel niche or custom query, and return top approved/verified topics.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        topic_query: { type: Type.STRING, description: 'Optional focused search query' },
        auto_approve_verified: {
          type: Type.BOOLEAN,
          description: 'Approve newly discovered verified publisher entries',
        },
      },
    },
  },
  {
    name: 'optimize_channel_strategy',
    description:
      'Update channel production defaults (content_kind, content_brief, audience, tone, subtitle_style, duration_seconds, posts_per_day) to grow engagement.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        content_kind: { type: Type.STRING },
        content_brief: { type: Type.STRING },
        audience: { type: Type.STRING },
        tone: { type: Type.STRING },
        subtitle_style: { type: Type.STRING },
        duration_seconds: { type: Type.INTEGER },
        posts_per_day: { type: Type.INTEGER },
      },
    },
  },
  {
    name: 'create_viral_video_drafts',
    description:
      'Generate 1 to 3 structured short-form video scripts grounded in approved research trends with scene search queries for synchronized visuals and voiceover.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        count: { type: Type.INTEGER, description: 'Number of drafts to create (1 to 3)' },
        angle: { type: Type.STRING, description: 'Framing angle or viewer question' },
        cta: { type: Type.STRING, description: 'Call to action at the end of the video' },
      },
      required: ['count'],
    },
  },
  {
    name: 'queue_voice_and_visual_renders',
    description:
      'Queue background 1080x1920 MP4 render jobs with free-tier voiceover narration, synchronous relatable scene images, and captions for unrendered drafts.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        content_ids: {
          type: Type.ARRAY,
          items: { type: Type.INTEGER },
          description: 'Optional specific content IDs; omit to render up to 3 latest unrendered drafts',
        },
        include_narration: { type: Type.BOOLEAN },
      },
    },
  },
  {
    name: 'approve_verified_drafts',
    description:
      'Approve completed drafts for publishing (requires channel agent_auto_approve policy or explicit allow_approve).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        content_ids: { type: Type.ARRAY, items: { type: Type.INTEGER } },
      },
    },
  },
  {
    name: 'schedule_ready_uploads',
    description:
      'Schedule approved, rendered videos into upcoming publish_youtube or publish_instagram queue slots respecting daily quota and simulation safety.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        max_to_schedule: { type: Type.INTEGER },
      },
    },
  },
  {
    name: 'publish_or_schedule_by_analytics',
    description:
      'Inspect channel analytics to recommend the best format/window and publish immediately or schedule ready MP4 videos to YouTube/Instagram (respecting OAuth and Simulation safety).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        mode: {
          type: Type.STRING,
          description: 'publish_now (upload ready video now) or schedule_optimal (queue for best slot)',
        },
        privacy_status: {
          type: Type.STRING,
          description: 'For YouTube: private, unlisted, or public (default private)',
        },
        max_videos: {
          type: Type.INTEGER,
          description: 'Number of ready videos to publish or schedule (1 to 3)',
        },
      },
    },
  },
  {
    name: 'pause_or_resume_automation',
    description:
      'Pause or resume future channel Auto-Pilot and optionally cancel ongoing queued/rendering video creation jobs without affecting already finished or published videos.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          description: 'pause or resume',
        },
        scope: {
          type: Type.STRING,
          description: 'channel (current channel only) or all_channels (all channels + global automation setting)',
        },
        cancel_active_jobs: {
          type: Type.BOOLEAN,
          description: 'When pausing, cancel ongoing pending/running/scheduled generation and render jobs (default true)',
        },
      },
      required: ['action'],
    },
  },
];

const MUTATING_AGENT_TOOLS = new Set([
  'optimize_channel_strategy',
  'create_viral_video_drafts',
  'queue_voice_and_visual_renders',
  'approve_verified_drafts',
  'schedule_ready_uploads',
  'publish_or_schedule_by_analytics',
  'pause_or_resume_automation',
]);

export function pauseOrResumeAutomation(
  db: Database.Database,
  ownerUid: string,
  channelId: number,
  params: {
    action: 'pause' | 'resume';
    scope?: 'channel' | 'all_channels';
    cancelActiveJobs?: boolean;
  },
) {
  const action: 'pause' | 'resume' = params.action === 'resume' ? 'resume' : 'pause';
  const scope: 'channel' | 'all_channels' = params.scope === 'all_channels' ? 'all_channels' : 'channel';
  const cancelActiveJobs = params.cancelActiveJobs !== false;
  const ts = nowIso();

  if (action === 'pause') {
    const targetChannelRows =
      scope === 'all_channels'
        ? (db.prepare('SELECT id FROM channels WHERE owner_uid = ?').all(ownerUid) as Array<{ id: number }>)
        : [{ id: channelId }];
    const targetIds = targetChannelRows.map((c) => c.id);

    let canceledJobs = 0;
    let canceledProjects = 0;

    if (cancelActiveJobs && targetIds.length > 0) {
      const placeholders = targetIds.map(() => '?').join(',');
      const activeJobs = db
        .prepare(
          `SELECT id FROM publishing_jobs
           WHERE owner_uid = ? AND channel_id IN (${placeholders})
             AND status IN ('pending', 'running', 'scheduled')`,
        )
        .all(ownerUid, ...targetIds) as Array<{ id: number }>;

      for (const job of activeJobs) {
        cancelRenderJobProcess(job.id);
      }

      const tx = db.transaction(() => {
        const jobRes = db
          .prepare(
            `UPDATE publishing_jobs
             SET status = 'canceled', stage = 'paused_by_agent', updated_at = ?
             WHERE owner_uid = ? AND channel_id IN (${placeholders})
               AND status IN ('pending', 'running', 'scheduled')`,
          )
          .run(ts, ownerUid, ...targetIds);
        canceledJobs = jobRes.changes;

        const projRes = db
          .prepare(
            `UPDATE content_projects
             SET status = 'canceled', auto_publish = 0, updated_at = ?
             WHERE owner_uid = ? AND channel_id IN (${placeholders})
               AND status IN ('queued', 'rendering')`,
          )
          .run(ts, ownerUid, ...targetIds);
        canceledProjects = projRes.changes;
      });
      tx();
    }

    if (scope === 'all_channels') {
      db.prepare("UPDATE channels SET agent_enabled = 0, automation_mode = 'manual', updated_at = ? WHERE owner_uid = ?").run(
        ts,
        ownerUid,
      );
      db.prepare('UPDATE user_settings SET automation_enabled = 0, updated_at = ? WHERE owner_uid = ?').run(ts, ownerUid);
    } else {
      db.prepare(
        "UPDATE channels SET agent_enabled = 0, automation_mode = 'manual', updated_at = ? WHERE id = ? AND owner_uid = ?",
      ).run(ts, channelId, ownerUid);
    }

    addOwnerLog(
      db,
      ownerUid,
      'ai-agent',
      `Paused ${scope === 'all_channels' ? 'all channels + global automation' : `channel #${channelId}`}; canceled ${canceledJobs} job(s) and ${canceledProjects} ongoing creation(s).`,
      channelId,
    );

    return {
      action: 'pause',
      scope,
      automation_enabled: scope === 'all_channels' ? false : undefined,
      agent_enabled: false,
      automation_mode: 'manual',
      canceled_jobs: canceledJobs,
      canceled_projects: canceledProjects,
    };
  }

  if (scope === 'all_channels') {
    db.prepare("UPDATE channels SET agent_enabled = 1, automation_mode = 'auto', updated_at = ? WHERE owner_uid = ? AND active = 1").run(
      ts,
      ownerUid,
    );
  } else {
    db.prepare(
      "UPDATE channels SET agent_enabled = 1, automation_mode = 'auto', updated_at = ? WHERE id = ? AND owner_uid = ?",
    ).run(ts, channelId, ownerUid);
  }
  db.prepare('UPDATE user_settings SET automation_enabled = 1, updated_at = ? WHERE owner_uid = ?').run(ts, ownerUid);

  addOwnerLog(
    db,
    ownerUid,
    'ai-agent',
    `Resumed automation for ${scope === 'all_channels' ? 'all active channels' : `channel #${channelId}`}.`,
    channelId,
  );

  return {
    action: 'resume',
    scope,
    automation_enabled: true,
    agent_enabled: true,
    automation_mode: 'auto',
    canceled_jobs: 0,
    canceled_projects: 0,
  };
}

interface ChannelRow {
  id: number;
  owner_uid: string;
  name: string;
  platform: 'youtube' | 'instagram';
  niche_id: number;
  language: string;
  audience: string;
  style: string;
  content_kind?: string;
  content_brief?: string;
  preferred_feed_url?: string;
  tone: string;
  duration_seconds: number;
  subtitle_style?: string;
  posts_per_day: number;
  publish_window_start: string;
  publish_window_end: string;
  timezone: string;
  automation_mode?: string;
  agent_enabled?: number;
  agent_goal?: string;
  agent_auto_approve?: number;
  approval_required?: number;
  publishing_mode?: string;
  training_profile_id?: number | null;
  active: number;
}

export function isFullAutoPublishingAllowed(channel: {
  publishing_mode?: string | null;
  approval_required?: number | boolean | null;
}): boolean {
  const mode = String(channel.publishing_mode || 'review');
  const approvalRequired =
    channel.approval_required === undefined || channel.approval_required === null
      ? true
      : Boolean(Number(channel.approval_required));
  return mode === 'full_auto' && !approvalRequired;
}

function buildAnalyticsGuidance(
  channel: ChannelRow,
  metrics: Record<string, unknown> | null,
  readyCount: number,
  publishedCount: number,
): string {
  if (!metrics) {
    return readyCount > 0
      ? `Analytics not linked yet — ${readyCount} rendered video(s) ready. Connect OAuth in Channels to pull views & watch time.`
      : 'Connect channel OAuth to track real views, likes, and watch time.';
  }
  const views = Number(metrics.period_views ?? metrics.total_channel_views ?? metrics.reach ?? 0) || 0;
  const likes = Number(metrics.period_likes ?? 0) || 0;
  const subsGained = Number(metrics.period_subscribers_gained ?? metrics.followers_count ?? 0) || 0;
  const watchMin = Number(metrics.period_minutes_watched ?? 0) || 0;
  if (views > 0 && watchMin > 0) {
    const avgMinPerView = watchMin / views;
    if (avgMinPerView < 0.35) {
      return `Avg watch ${Math.round(avgMinPerView * 60)}s across ${views} views (${likes} likes, +${subsGained} subs). Tighten first-3s hook & use ~30s punchy pacing.`;
    }
    return `Strong retention (${Math.round(avgMinPerView * 60)}s avg watch across ${views} views, ${likes} likes, +${subsGained} subs). Keep current ${channel.duration_seconds}s format and post consistently during ${channel.publish_window_start}–${channel.publish_window_end}.`;
  }
  return `Channel metrics show ${views.toLocaleString()} views/reach, ${subsGained} followers/subs, ${publishedCount} studio post(s). Optimal publish window: ${channel.publish_window_start}–${channel.publish_window_end}.`;
}

function getChannelTodayStartIso(timezone: string): string {
  return getChannelLocalDayStartIso(timezone || 'UTC');
}

export interface ChannelPlanQuotaStatus {
  dailyLimit: number;
  activeInPipeline: number;
  queuedDueToday: number;
  createdToday: number;
  publishedToday: number;
  openSlots: number;
  todayStartIso: string;
}

export function getChannelPlanQuota(
  db: Database.Database,
  ownerUid: string,
  channel: { id: number; posts_per_day?: number; timezone?: string },
): ChannelPlanQuotaStatus {
  const dailyLimit = Math.min(3, Math.max(1, Math.round(Number(channel.posts_per_day) || 1)));
  const todayStartIso = getChannelTodayStartIso(channel.timezone || 'UTC');
  const next24hIso = new Date(Date.now() + 24 * 3_600_000).toISOString();

  const activeInPipeline = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM content_projects cp
         WHERE cp.channel_id = ? AND cp.owner_uid = ?
           AND cp.status IN ('draft', 'rendering', 'ready')
           AND cp.approval_status != 'rejected'
           AND NOT EXISTS (
             SELECT 1 FROM published_posts pp
             WHERE pp.content_id = cp.id AND pp.owner_uid = ? AND pp.channel_id = ?
           )`,
      )
      .get(channel.id, ownerUid, ownerUid, channel.id) as { c: number }
  ).c;

  const queuedDueToday = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM content_projects
         WHERE channel_id = ? AND owner_uid = ?
           AND status = 'queued' AND approval_status != 'rejected'
           AND (generate_at IS NULL OR generate_at <= ?)`,
      )
      .get(channel.id, ownerUid, next24hIso) as { c: number }
  ).c;

  const createdToday = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM content_projects
         WHERE channel_id = ? AND owner_uid = ?
           AND status NOT IN ('canceled', 'failed')
           AND approval_status != 'rejected'
           AND created_at >= ?`,
      )
      .get(channel.id, ownerUid, todayStartIso) as { c: number }
  ).c;

  const publishedToday = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM published_posts
         WHERE owner_uid = ? AND channel_id = ? AND published_at >= ?`,
      )
      .get(ownerUid, channel.id, todayStartIso) as { c: number }
  ).c;

  const occupied = Math.max(activeInPipeline + queuedDueToday, createdToday);
  const openSlots = Math.max(0, dailyLimit - occupied);

  return {
    dailyLimit,
    activeInPipeline,
    queuedDueToday,
    createdToday,
    publishedToday,
    openSlots,
    todayStartIso,
  };
}

function createAgentToolset(
  db: Database.Database,
  ownerUid: string,
  channel: ChannelRow,
  userSettings: ReturnType<typeof getOrInitUserSettings>,
  options?: {
    allowAutoApproveOverride?: boolean;
    allowLivePublish?: boolean;
    allowPlanOverride?: boolean;
    triggerType?: 'manual' | 'autonomous';
    fetchFn?: typeof fetch;
  },
) {
  const actions: string[] = [];
  const createdDraftIds: number[] = [];
  let latestAnalyticsSnapshot: Record<string, unknown> | null = null;
  const fetchFn = options?.fetchFn || fetch;

  const executeTool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    switch (name) {
      case 'audit_channel_state': {
        const niche = db.prepare('SELECT name FROM niches WHERE id = ?').get(channel.niche_id) as { name: string } | undefined;
        const account = db
          .prepare('SELECT connected, account_label, account_type, granted_scopes FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
          .get(channel.id, ownerUid) as
          | { connected: number; account_label: string; account_type: string; granted_scopes: string }
          | undefined;
        const drafts = db
          .prepare(
            `SELECT id, title, status, approval_status, rendered_path, staged_video_url, scheduled_publish_at
             FROM content_projects WHERE channel_id = ? AND owner_uid = ? AND status != 'canceled'
             ORDER BY created_at DESC LIMIT 20`,
          )
          .all(channel.id, ownerUid) as Array<{
            id: number;
            title: string;
            status: string;
            approval_status: string;
            rendered_path: string | null;
            staged_video_url: string | null;
            scheduled_publish_at: string | null;
          }>;
        const trends = db
          .prepare(
            `SELECT id, topic, source_title, review_status, verified
             FROM trends WHERE owner_uid = ? AND niche_id = ? AND review_status != 'rejected'
             ORDER BY verified DESC, fetched_at DESC LIMIT 10`,
          )
          .all(ownerUid, channel.niche_id);
        const latestAnalytics = db
          .prepare(
            'SELECT metrics_json, fetched_at FROM analytics_snapshots WHERE owner_uid = ? AND channel_id = ? ORDER BY fetched_at DESC LIMIT 1',
          )
          .get(ownerUid, channel.id) as { metrics_json: string; fetched_at: string } | undefined;
        const parsedLatest = latestAnalytics ? (JSON.parse(latestAnalytics.metrics_json || '{}') as Record<string, unknown>) : null;
        if (parsedLatest && Object.keys(parsedLatest).length > 0) {
          latestAnalyticsSnapshot = parsedLatest;
        }

        const planStatus = getChannelPlanQuota(db, ownerUid, channel);

        actions.push('Audited channel state, plan quota, connected account, and queue');
        return {
          channel: {
            id: channel.id,
            name: channel.name,
            platform: channel.platform,
            niche: niche?.name || 'General',
            language: channel.language,
            content_kind: channel.content_kind || channel.style,
            content_brief: channel.content_brief || '',
            audience: channel.audience,
            tone: channel.tone,
            duration_seconds: channel.duration_seconds,
            subtitle_style: channel.subtitle_style || 'Bold',
            posts_per_day: channel.posts_per_day,
            publish_window: `${channel.publish_window_start}-${channel.publish_window_end}`,
            automation_mode: channel.automation_mode || 'manual',
            publishing_mode: channel.publishing_mode || 'review',
            approval_required: channel.approval_required === undefined ? true : Boolean(Number(channel.approval_required)),
            agent_auto_approve: isFullAutoPublishingAllowed(channel),
          },
          plan_quota: {
            daily_limit: planStatus.dailyLimit,
            active_in_pipeline: planStatus.activeInPipeline,
            queued_due_today: planStatus.queuedDueToday,
            created_today: planStatus.createdToday,
            published_today: planStatus.publishedToday,
            open_slots: planStatus.openSlots,
            strict_plan_mode: true,
          },
          oauth_connected: Boolean(account?.connected),
          account_label: account?.account_label || '',
          simulation_mode: Boolean(userSettings.simulation_mode),
          automation_enabled: Boolean(userSettings.automation_enabled),
          tts_provider: userSettings.tts_provider,
          drafts_summary: {
            total: drafts.length,
            drafts_needing_render: drafts
              .filter((d) => !d.rendered_path && !d.staged_video_url && (d.status === 'draft' || d.status === 'ready'))
              .map((d) => d.id),
            ready_to_schedule: drafts
              .filter((d) => (d.rendered_path || d.staged_video_url) && d.approval_status === 'approved' && d.status !== 'published')
              .map((d) => d.id),
            ready_needs_approval: drafts
              .filter((d) => (d.rendered_path || d.staged_video_url) && d.approval_status !== 'approved' && d.status !== 'published')
              .map((d) => d.id),
            recent: drafts.slice(0, 6).map((d) => ({
              id: d.id,
              title: d.title,
              status: d.status,
              approval_status: d.approval_status,
            })),
          },
          available_trends: trends,
          latest_analytics: parsedLatest,
        };
      }

      case 'fetch_live_analytics': {
        const days = Math.min(90, Math.max(7, Number(args.days) || 28));
        const live = await fetchChannelAnalytics(db, ownerUid, channel.id, days, fetchFn);
        const readyCount = (
          db
            .prepare(
              "SELECT COUNT(*) as c FROM content_projects WHERE owner_uid = ? AND channel_id = ? AND status = 'ready' AND (rendered_path IS NOT NULL OR staged_video_url IS NOT NULL)",
            )
            .get(ownerUid, channel.id) as { c: number }
        ).c;
        const publishedCount = (
          db.prepare('SELECT COUNT(*) as c FROM published_posts WHERE owner_uid = ? AND channel_id = ?').get(ownerUid, channel.id) as {
            c: number;
          }
        ).c;

        let metrics = live.metrics as Record<string, unknown> | null;
        if (!metrics) {
          const cached = db
            .prepare(
              'SELECT metrics_json, fetched_at FROM analytics_snapshots WHERE owner_uid = ? AND channel_id = ? ORDER BY fetched_at DESC LIMIT 1',
            )
            .get(ownerUid, channel.id) as { metrics_json: string; fetched_at: string } | undefined;
          if (cached) {
            metrics = JSON.parse(cached.metrics_json || '{}') as Record<string, unknown>;
          }
        }
        latestAnalyticsSnapshot = {
          available: live.available,
          platform: live.platform,
          time_range: live.time_range,
          metrics: metrics || {},
          ready_videos: readyCount,
          published_videos: publishedCount,
          unavailable_reason: live.unavailable_reason || null,
        };
        const guidance = buildAnalyticsGuidance(channel, metrics, readyCount, publishedCount);
        actions.push(
          live.available
            ? `Fetched live ${channel.platform} analytics (${live.time_range})`
            : `Checked channel analytics (${live.unavailable_reason || 'OAuth not connected yet'})`,
        );
        return {
          ...latestAnalyticsSnapshot,
          recommendation: guidance,
        };
      }

      case 'research_niche_trends': {
        const topicQuery = typeof args.topic_query === 'string' && args.topic_query.trim()
          ? args.topic_query.trim()
          : channel.content_brief || undefined;
        const result = await discoverNicheTrends(
          db,
          ownerUid,
          channel.niche_id,
          channel.id,
          channel.preferred_feed_url || undefined,
          topicQuery,
        );
        let autoApproved = 0;
        if (args.auto_approve_verified !== false) {
          const upd = db
            .prepare(
              "UPDATE trends SET review_status = 'approved', reviewed_at = ? WHERE owner_uid = ? AND niche_id = ? AND verified = 1 AND review_status = 'pending'",
            )
            .run(nowIso(), ownerUid, channel.niche_id);
          autoApproved = upd.changes;
        }
        const topTrends = db
          .prepare(
            "SELECT id, topic, source_title, publisher, source_url FROM trends WHERE owner_uid = ? AND niche_id = ? AND review_status != 'rejected' ORDER BY verified DESC, fetched_at DESC LIMIT 8",
          )
          .all(ownerUid, channel.niche_id);
        actions.push(`Researched ${result.discovered} live trend(s); auto-approved ${autoApproved} verified source(s)`);
        return {
          discovered: result.discovered,
          auto_approved: autoApproved,
          errors: result.errors,
          top_trends: topTrends,
        };
      }

      case 'optimize_channel_strategy': {
        const updates: string[] = [];
        const params: unknown[] = [];
        if (typeof args.content_kind === 'string' && args.content_kind.trim()) {
          updates.push('content_kind = ?', 'style = ?');
          const ck = args.content_kind.trim().slice(0, 80);
          params.push(ck, ck);
          channel.content_kind = ck;
        }
        if (typeof args.content_brief === 'string' && args.content_brief.trim()) {
          const cb = args.content_brief.trim().slice(0, 300);
          updates.push('content_brief = ?');
          params.push(cb);
          channel.content_brief = cb;
        }
        if (typeof args.audience === 'string' && args.audience.trim()) {
          const aud = args.audience.trim().slice(0, 200);
          updates.push('audience = ?');
          params.push(aud);
          channel.audience = aud;
        }
        if (typeof args.tone === 'string' && args.tone.trim()) {
          const t = args.tone.trim().slice(0, 80);
          updates.push('tone = ?');
          params.push(t);
          channel.tone = t;
        }
        if (typeof args.subtitle_style === 'string' && ['Bold', 'Minimal', 'High Contrast', 'None'].includes(args.subtitle_style)) {
          updates.push('subtitle_style = ?');
          params.push(args.subtitle_style);
          channel.subtitle_style = args.subtitle_style;
        }
        if (typeof args.duration_seconds === 'number' && Number.isFinite(args.duration_seconds)) {
          const dur = Math.min(90, Math.max(15, Math.round(args.duration_seconds)));
          updates.push('duration_seconds = ?');
          params.push(dur);
          channel.duration_seconds = dur;
        }
        if (typeof args.posts_per_day === 'number' && Number.isFinite(args.posts_per_day)) {
          const ppd = Math.min(3, Math.max(1, Math.round(args.posts_per_day)));
          updates.push('posts_per_day = ?');
          params.push(ppd);
          channel.posts_per_day = ppd;
        }
        if (updates.length > 0) {
          updates.push('updated_at = ?');
          params.push(nowIso(), channel.id, ownerUid);
          db.prepare(`UPDATE channels SET ${updates.join(', ')} WHERE id = ? AND owner_uid = ?`).run(...params);
          actions.push(`Updated channel strategy (${updates.length - 1} setting(s))`);
        }
        return { updated: updates.length > 0, channel_id: channel.id };
      }

      case 'create_viral_video_drafts': {
        const planStatus = getChannelPlanQuota(db, ownerUid, channel);
        const requestedCount = Math.min(3, Math.max(1, Math.round(Number(args.count) || 1)));
        const allowCount = options?.allowPlanOverride
          ? requestedCount
          : Math.min(requestedCount, planStatus.openSlots);

        if (allowCount <= 0) {
          actions.push(
            `Skipped creating extra videos — channel plan already stocked (${planStatus.activeInPipeline}/${planStatus.dailyLimit} active, ${planStatus.createdToday} created today)`,
          );
          return {
            created_drafts: [],
            skipped_by_plan: true,
            plan_quota: planStatus,
            reason: `Channel plan quota (${planStatus.dailyLimit}/day) is already full. No unnecessary video created.`,
          };
        }

        const angle = typeof args.angle === 'string' ? args.angle.trim().slice(0, 300) : '';
        const cta = typeof args.cta === 'string' ? args.cta.trim().slice(0, 200) : 'Follow for daily updates!';
        const niche = db.prepare('SELECT name FROM niches WHERE id = ?').get(channel.niche_id) as { name: string } | undefined;
        const nicheName = niche?.name || 'General';

        // Gather already-used trends and topics on this channel to strictly prevent duplicates
        const priorRows = db
          .prepare(
            `SELECT trend_id, title, topic FROM content_projects
             WHERE owner_uid = ? AND channel_id = ? AND status != 'canceled'
             ORDER BY created_at DESC LIMIT 80`,
          )
          .all(ownerUid, channel.id) as Array<{ trend_id: number | null; title: string; topic: string }>;

        const usedTrendIds = priorRows.map((r) => r.trend_id).filter((id): id is number => typeof id === 'number');
        const usedTopics = priorRows.flatMap((r) => [r.topic, r.title]).filter(Boolean);

        const rawTrends = db
          .prepare(
            `SELECT * FROM trends
             WHERE owner_uid = ? AND niche_id = ? AND review_status != 'rejected'
             ORDER BY review_status = 'approved' DESC, verified DESC, fetched_at DESC
             LIMIT 30`,
          )
          .all(ownerUid, channel.niche_id) as Array<{
            id: number;
            topic: string;
            source_title: string;
            source_url: string;
            publisher: string;
            published_at: string | null;
            fetched_at: string;
            summary: string;
            verified: number;
            review_status: string;
          }>;

        const filteredTrends = filterAndScoreTrendsForChannel(rawTrends, {
          nicheName,
          contentKind: channel.content_kind || channel.style,
          contentBrief: channel.content_brief || '',
          audience: channel.audience || '',
          agentGoal: channel.agent_goal || '',
          usedTopics,
          usedTrendIds,
        });

        const trainingProfile = resolveEffectiveTrainingProfile(db, ownerUid, {
          channelId: channel.id,
          explicitProfileId: channel.training_profile_id,
        });
        const trainedContext = buildTrainedPromptBlock(trainingProfile);
        const { providerName: llmProviderName, modelId: effectiveModel } = resolveAgentProviderAndModel(userSettings);
        const effectiveOllamaModel =
          llmProviderName === 'ollama' && trainingProfile?.ollama_custom_model
            ? trainingProfile.ollama_custom_model
            : llmProviderName === 'ollama'
              ? effectiveModel
              : userSettings.ollama_model || config.ollamaModel;
        const effectiveModelOverride =
          llmProviderName === 'ollama' && trainingProfile?.ollama_custom_model
            ? trainingProfile.ollama_custom_model
            : effectiveModel;

        const created: Array<{
          id: number;
          title: string;
          claims_count: number;
          selection_score: number;
          candidates_evaluated: number;
          selection_reasons: string[];
        }> = [];
        const selectionReports: Array<{
          chosen_title: string;
          chosen_topic: string;
          score: number;
          candidates_evaluated: number;
          reasons: string[];
          rejected_candidates: Array<{ topic: string; title: string; score: number }>;
        }> = [];

        const usedInThisRun = new Set<string>(usedTopics.map((t) => t.toLowerCase()));
        let trendCursor = 0;

        for (let slotIdx = 0; slotIdx < allowCount; slotIdx++) {
          type TrendItem = (typeof filteredTrends.accepted)[number];
          const primaryTrend: TrendItem | null = filteredTrends.accepted[trendCursor] || null;
          if (primaryTrend) trendCursor++;
          const secondaryTrend: TrendItem | null = filteredTrends.accepted[trendCursor] || null;
          if (secondaryTrend) trendCursor++;

          const fallbackTopic = `${channel.content_kind || channel.style}: ${channel.content_brief || nicheName}`.slice(0, 280);
          const candidateSpecs: Array<{
            topic: string;
            angle: string;
            trend: TrendItem | null;
            trendScore: number;
          }> = [];

          if (primaryTrend) {
            const t1 = (primaryTrend.source_title || primaryTrend.topic).slice(0, 280);
            usedInThisRun.add(t1.toLowerCase());
            candidateSpecs.push({
              topic: t1,
              angle: angle || channel.content_brief || 'Clear practical breakdown with key term and real example',
              trend: primaryTrend,
              trendScore: primaryTrend.plan_score,
            });
            if (secondaryTrend) {
              const t2 = (secondaryTrend.source_title || secondaryTrend.topic).slice(0, 280);
              usedInThisRun.add(t2.toLowerCase());
              candidateSpecs.push({
                topic: t2,
                angle: angle || channel.content_brief || 'Actionable walkthrough & real-world impact',
                trend: secondaryTrend,
                trendScore: secondaryTrend.plan_score,
              });
            } else {
              // Same filtered verified trend evaluated under a second distinct framing angle to choose the sharpest script
              candidateSpecs.push({
                topic: t1,
                angle: 'Common mistake vs smart workflow comparison with concrete real-world numbers',
                trend: primaryTrend,
                trendScore: primaryTrend.plan_score,
              });
            }
          } else {
            const topicA = usedInThisRun.has(fallbackTopic.toLowerCase())
              ? `${channel.content_brief || nicheName} — practical workflow tip #${slotIdx + 1}`.slice(0, 280)
              : fallbackTopic;
            candidateSpecs.push({
              topic: topicA,
              angle: angle || channel.content_brief || 'Practical real-world breakdown with concrete example',
              trend: null,
              trendScore: 60,
            });
            candidateSpecs.push({
              topic: `${channel.content_brief || nicheName} — essential tool breakdown`.slice(0, 280),
              angle: 'Key term explained simply plus step-by-step example',
              trend: null,
              trendScore: 58,
            });
          }

          const generatedCandidates: Array<{
            draft: StructuredDraftOutput & { fallback_from?: string };
            topic: string;
            trend: TrendItem | null;
            trendScore: number;
            angle: string;
          }> = [];

          let firstErr: unknown = null;
          for (const spec of candidateSpecs) {
            try {
              const draft = await generateDraftWithProviderFallback({
                input: {
                  platform: channel.platform,
                  niche: nicheName,
                  topic: spec.topic,
                  language: channel.language,
                  audience: channel.audience || `Viewers interested in ${nicheName}`,
                  durationSeconds: channel.duration_seconds || 35,
                  tone: channel.tone || 'Clear and engaging',
                  style: channel.content_kind || channel.style || 'Educational Explainer',
                  cta,
                  angle: spec.angle,
                  trainedSystemContext: trainedContext || undefined,
                  sourceMaterial: spec.trend
                    ? {
                        title: spec.trend.source_title,
                        url: spec.trend.source_url,
                        publisher: spec.trend.publisher,
                        publishedAt: spec.trend.published_at,
                        summary: spec.trend.summary,
                        verified: Boolean(spec.trend.verified),
                      }
                    : null,
                },
                primaryProvider: llmProviderName,
                geminiModel: llmProviderName === 'gemini' ? effectiveModel : userSettings.gemini_model || config.geminiModel,
                ollamaUrl: userSettings.ollama_url || config.ollamaUrl,
                ollamaModel: effectiveOllamaModel,
                modelOverride: effectiveModelOverride,
                freeTierOnly: Boolean(userSettings.free_tier_only),
              });
              generatedCandidates.push({
                draft,
                topic: spec.topic,
                trend: spec.trend,
                trendScore: spec.trendScore,
                angle: spec.angle,
              });
            } catch (candErr) {
              if (!firstErr) firstErr = candErr;
            }
          }

          if (generatedCandidates.length === 0) {
            throw firstErr || new Error('Failed to generate candidate scripts for channel plan.');
          }

          const selection = selectBestScriptCandidate(generatedCandidates, {
            niche: nicheName,
            contentKind: channel.content_kind || channel.style,
            contentBrief: channel.content_brief || '',
            durationSeconds: channel.duration_seconds || 35,
          });
          const best = selection.winner;
          const generated = best.draft;

          const ts = nowIso();
          const briefJson = JSON.stringify({
            content_kind: channel.content_kind || channel.style,
            audience: channel.audience,
            cta,
            angle: best.angle,
            created_by_agent: true,
            selection_score: selection.winnerScore.score,
            selection_reasons: selection.winnerScore.reasons,
            candidates_evaluated: generatedCandidates.length,
            filtered_out_count: filteredTrends.rejected.length,
          });
          const autoPublishFlag = isFullAutoPublishingAllowed(channel) ? 1 : 0;
          const presenterMode = (userSettings.presenter_mode || 'auto').slice(0, 30);
          const ins = db
            .prepare(
              `INSERT INTO content_projects (
                 owner_uid, channel_id, trend_id, title, hook, topic, language, duration_seconds, tone,
                 script, description, hashtags_json, scenes_json, claims_to_check_json, source_urls_json,
                 sourced_facts_json, creative_suggestions_json, provider_name, model_id,
                 subtitle_style, include_narration, auto_render, auto_publish, training_profile_id, presenter_mode,
                 production_brief_json, approval_status, status, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, 'pending_review', 'draft', ?, ?)`,
            )
            .run(
              ownerUid,
              channel.id,
              best.trend ? best.trend.id : null,
              generated.title,
              generated.hook,
              best.topic.slice(0, 280),
              channel.language,
              channel.duration_seconds || 35,
              channel.tone || 'Clear and engaging',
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
              channel.subtitle_style || 'Bold',
              autoPublishFlag,
              trainingProfile?.id ?? null,
              presenterMode,
              briefJson,
              ts,
              ts,
            );
          const id = Number(ins.lastInsertRowid);
          createdDraftIds.push(id);
          created.push({
            id,
            title: generated.title,
            claims_count: generated.claims_to_check.length,
            selection_score: selection.winnerScore.score,
            candidates_evaluated: generatedCandidates.length,
            selection_reasons: selection.winnerScore.reasons,
          });
          selectionReports.push({
            chosen_title: generated.title,
            chosen_topic: best.topic,
            score: selection.winnerScore.score,
            candidates_evaluated: generatedCandidates.length,
            reasons: selection.winnerScore.reasons,
            rejected_candidates: selection.rejected.map((r) => ({ topic: r.topic, title: r.title, score: r.score })),
          });
        }

        actions.push(
          `Filtered ${rawTrends.length} topic(s) (${filteredTrends.rejected.length} off-plan/used skipped) and selected ${created.length} best script(s)`,
        );
        return {
          created_drafts: created,
          skipped_by_plan: false,
          plan_quota: getChannelPlanQuota(db, ownerUid, channel),
          filtered_out_topics: filteredTrends.rejected.slice(0, 6),
          best_script_selection: selectionReports,
        };
      }

      case 'queue_voice_and_visual_renders': {
        const includeNarration = args.include_narration !== false;
        const planQuota = getChannelPlanQuota(db, ownerUid, channel);
        const requestedIds = Array.isArray(args.content_ids)
          ? args.content_ids.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
          : [];

        const targetIds = requestedIds.length > 0
          ? requestedIds.slice(0, planQuota.dailyLimit)
          : createdDraftIds.length > 0
            ? createdDraftIds.slice(0, planQuota.dailyLimit)
            : (
                db
                  .prepare(
                    `SELECT id FROM content_projects
                     WHERE channel_id = ? AND owner_uid = ? AND status IN ('draft', 'ready') AND rendered_path IS NULL AND staged_video_url IS NULL AND approval_status != 'rejected'
                     ORDER BY created_at DESC LIMIT ?`,
                  )
                  .all(channel.id, ownerUid, planQuota.dailyLimit) as Array<{ id: number }>
              ).map((r) => r.id);

        const queuedIds: number[] = [];
        const ts = nowIso();
        for (const cid of targetIds) {
          const exists = db
            .prepare(
              "SELECT id, status FROM content_projects WHERE id = ? AND channel_id = ? AND owner_uid = ? AND status IN ('draft', 'ready', 'failed') AND rendered_path IS NULL AND staged_video_url IS NULL",
            )
            .get(cid, channel.id, ownerUid) as { id: number; status: string } | undefined;
          if (!exists) continue;
          const hasPendingRender = db
            .prepare("SELECT id FROM publishing_jobs WHERE content_id = ? AND job_type IN ('render', 'retry_video') AND status IN ('pending', 'running', 'rendering', 'generating') LIMIT 1")
            .get(cid);
          if (hasPendingRender) continue;

          const shouldAutoPub = isFullAutoPublishingAllowed(channel) ? 1 : 0;
          db.prepare(
            "UPDATE content_projects SET include_narration = ?, auto_render = 1, auto_publish = CASE WHEN ? = 1 THEN 1 ELSE auto_publish END, subtitle_style = ?, status = 'rendering', updated_at = ? WHERE id = ? AND owner_uid = ?",
          ).run(includeNarration ? 1 : 0, shouldAutoPub, channel.subtitle_style || 'Bold', ts, cid, ownerUid);
          db.prepare(
            `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, attempts, idempotency_key, created_at, updated_at)
             VALUES (?, ?, ?, 'render', 'pending', 'queued_agent_render', 0, 0, ?, ?, ?)`,
          ).run(
            ownerUid,
            channel.id,
            cid,
            createDeterministicIdempotencyKey({
              ownerUid,
              channelId: channel.id,
              contentId: cid,
              platform: channel.platform,
              jobType: 'render',
              scheduledSlot: 'auto',
            }),
            ts,
            ts,
          );
          queuedIds.push(cid);
        }

        actions.push(`Queued ${queuedIds.length} voiceover + scene visual MP4 render(s)`);
        return { queued_content_ids: queuedIds, narration_enabled: includeNarration };
      }

      case 'approve_verified_drafts': {
        const allowApprove = isFullAutoPublishingAllowed(channel);
        if (!allowApprove) {
          actions.push('Kept drafts in review queue (Review Mode requires human approval)');
          return {
            approved: 0,
            reason: 'Review Mode is active (human approval required). Approve drafts manually or explicitly enable Full Auto with confirmation.',
          };
        }
        const ids = Array.isArray(args.content_ids) && args.content_ids.length > 0
          ? args.content_ids.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
          : createdDraftIds;

        const now = nowIso();
        let approved = 0;
        const rows = ids.length > 0
          ? (db
              .prepare(
                `SELECT id FROM content_projects WHERE owner_uid = ? AND channel_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
              )
              .all(ownerUid, channel.id, ...ids) as Array<{ id: number }>)
          : (db
              .prepare(
                "SELECT id FROM content_projects WHERE owner_uid = ? AND channel_id = ? AND approval_status = 'pending_review' AND status != 'canceled' ORDER BY created_at DESC LIMIT 5",
              )
              .all(ownerUid, channel.id) as Array<{ id: number }>);

        for (const r of rows) {
          db.prepare(
            "UPDATE content_projects SET approval_status = 'approved', approved_at = ?, approved_by = 'agent_full_auto', updated_at = ? WHERE id = ? AND owner_uid = ?",
          ).run(now, now, r.id, ownerUid);
          approved++;
        }
        actions.push(`Approved ${approved} draft(s)`);
        return { approved };
      }

      case 'schedule_ready_uploads': {
        if (userSettings.simulation_mode) {
          actions.push('Simulation Mode active — skipped live scheduling');
          return {
            scheduled: 0,
            reason: 'Simulation Mode is ON; disable Simulation Mode in Settings to schedule live uploads.',
          };
        }
        if (!userSettings.automation_enabled) {
          actions.push('Automation paused — videos remain ready for manual upload');
          return {
            scheduled: 0,
            reason: 'Scheduled Automation is paused in Settings; videos remain ready for upload.',
          };
        }
        const maxSched = Math.min(3, Math.max(1, Math.round(Number(args.max_to_schedule) || channel.posts_per_day || 1)));
        const ready = db
          .prepare(
            `SELECT cp.id, cp.rendered_path, cp.staged_video_url, cp.scheduled_publish_at
             FROM content_projects cp
             WHERE cp.owner_uid = ? AND cp.channel_id = ? AND cp.approval_status = 'approved'
               AND cp.status = 'ready' AND (cp.rendered_path IS NOT NULL OR cp.staged_video_url IS NOT NULL)
               AND NOT EXISTS (
                 SELECT 1 FROM publishing_jobs pj
                 WHERE pj.content_id = cp.id
                   AND pj.job_type LIKE 'publish_%'
                   AND pj.status IN ('pending', 'running', 'scheduled', 'published')
               )
             ORDER BY cp.created_at ASC LIMIT ?`,
          )
          .all(ownerUid, channel.id, maxSched) as Array<{
            id: number;
            rendered_path: string | null;
            staged_video_url: string | null;
            scheduled_publish_at: string | null;
          }>;

        let scheduled = 0;
        const now = nowIso();
        const jobType = channel.platform === 'instagram' ? 'publish_instagram' : 'publish_youtube';
        for (const r of ready) {
          if (channel.platform === 'instagram' && !r.staged_video_url && config.mediaStorageProvider !== 's3') {
            continue;
          }
          const ins = db
            .prepare(
              `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'scheduled', 'agent_scheduled_publish', 0, ?, ?, ?, ?)`,
            )
            .run(
              ownerUid,
              channel.id,
              r.id,
              jobType,
              r.scheduled_publish_at || new Date(Date.now() + (scheduled + 1) * 3_600_000).toISOString(),
              createDeterministicIdempotencyKey({
                ownerUid,
                channelId: channel.id,
                contentId: r.id,
                platform: channel.platform,
                jobType,
                scheduledSlot: r.scheduled_publish_at || 'auto',
              }),
              now,
              now,
            );
          if (ins.changes > 0) {
            db.prepare('UPDATE content_projects SET auto_publish = 1, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
              now,
              r.id,
              ownerUid,
            );
            scheduled++;
          }
        }
        actions.push(`Scheduled ${scheduled} ready video(s) for ${channel.platform}`);
        return { scheduled, platform: channel.platform };
      }

      case 'publish_or_schedule_by_analytics': {
        const mode = args.mode === 'publish_now' ? 'publish_now' : 'schedule_optimal';
        const privacyStatus = ['private', 'unlisted', 'public'].includes(String(args.privacy_status))
          ? (String(args.privacy_status) as 'private' | 'unlisted' | 'public')
          : 'private';
        const maxVideos = Math.min(3, Math.max(1, Math.round(Number(args.max_videos) || 1)));

        const analyticsReport = await fetchChannelAnalytics(db, ownerUid, channel.id, 28, fetchFn);
        if (analyticsReport.metrics) {
          latestAnalyticsSnapshot = analyticsReport.metrics as Record<string, unknown>;
        }

        const readyDrafts = db
          .prepare(
            `SELECT id, title, approval_status, rendered_path, staged_video_url, scheduled_publish_at
             FROM content_projects
             WHERE owner_uid = ? AND channel_id = ? AND status = 'ready'
               AND (rendered_path IS NOT NULL OR staged_video_url IS NOT NULL)
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(ownerUid, channel.id, maxVideos) as Array<{
            id: number;
            title: string;
            approval_status: string;
            rendered_path: string | null;
            staged_video_url: string | null;
            scheduled_publish_at: string | null;
          }>;

        if (readyDrafts.length === 0) {
          actions.push('Checked ready videos — none rendered yet');
          return {
            analytics_available: analyticsReport.available,
            metrics: analyticsReport.metrics,
            published: 0,
            scheduled: 0,
            reason: 'No rendered MP4 videos are ready yet. Create or render a video first, then I can publish it.',
          };
        }

        const canApprove = isFullAutoPublishingAllowed(channel);
        const now = nowIso();
        const publishedItems: Array<{ content_id: number; status: string; url?: string; message?: string }> = [];
        const scheduledItems: Array<{ content_id: number; scheduled_at: string }> = [];
        const skippedReasons: string[] = [];

        for (const item of readyDrafts) {
          if (item.approval_status !== 'approved') {
            if (canApprove) {
              db.prepare(
                "UPDATE content_projects SET approval_status = 'approved', approved_at = ?, approved_by = 'agent_full_auto', updated_at = ? WHERE id = ? AND owner_uid = ?",
              ).run(now, now, item.id, ownerUid);
            } else {
              skippedReasons.push(`Draft #${item.id} ("${item.title}") needs approval first (Review Mode active).`);
              continue;
            }
          }

          if (mode === 'publish_now') {
            if (!userSettings.simulation_mode && !options?.allowLivePublish) {
              skippedReasons.push('Enable "Allow AI live upload" toggle in Live AI Manager before commanding immediate uploads.');
              continue;
            }
            try {
              if (channel.platform === 'youtube') {
                const res = await publishToYouTube(
                  db,
                  ownerUid,
                  item.id,
                  {
                    privacyStatus,
                    confirmLive: Boolean(options?.allowLivePublish),
                    uploadSubtitles: true,
                  },
                  fetchFn,
                );
                publishedItems.push({
                  content_id: item.id,
                  status: res.status,
                  url: res.video_url,
                  message: res.message,
                });
              } else {
                const res = await publishToInstagramReel(
                  db,
                  ownerUid,
                  item.id,
                  {
                    confirmLive: Boolean(options?.allowLivePublish),
                    includeSubtitlesInCaption: true,
                  },
                  fetchFn,
                );
                publishedItems.push({
                  content_id: item.id,
                  status: res.status,
                  url: res.permalink,
                  message: res.message,
                });
              }
            } catch (err) {
              skippedReasons.push(redactSecrets(err));
            }
          } else {
            const jobType = channel.platform === 'instagram' ? 'publish_instagram' : 'publish_youtube';
            const slotIso = item.scheduled_publish_at || new Date(Date.now() + (scheduledItems.length + 1) * 3_600_000).toISOString();
            const ins = db
              .prepare(
                `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 'scheduled', 'analytics_optimal_slot', 0, ?, ?, ?, ?)`,
              )
              .run(
                ownerUid,
                channel.id,
                item.id,
                jobType,
                slotIso,
                createDeterministicIdempotencyKey({
                  ownerUid,
                  channelId: channel.id,
                  contentId: item.id,
                  platform: channel.platform,
                  jobType,
                  scheduledSlot: slotIso,
                }),
                now,
                now,
              );
            if (ins.changes > 0) {
              scheduledItems.push({ content_id: item.id, scheduled_at: slotIso });
            }
          }
        }

        if (publishedItems.length > 0) {
          actions.push(
            userSettings.simulation_mode
              ? `Ran simulation publish check on ${publishedItems.length} video(s)`
              : `Published ${publishedItems.length} video(s) live to ${channel.platform} based on analytics`,
          );
        } else if (scheduledItems.length > 0) {
          actions.push(`Scheduled ${scheduledItems.length} ready video(s) into optimal ${channel.platform} slot(s)`);
        }

        return {
          analytics_available: analyticsReport.available,
          metrics: analyticsReport.metrics,
          analytics_recommendation: buildAnalyticsGuidance(channel, analyticsReport.metrics as Record<string, unknown> | null, readyDrafts.length, 0),
          simulation_mode: Boolean(userSettings.simulation_mode),
          published: publishedItems,
          scheduled: scheduledItems,
          notes: skippedReasons,
        };
      }

      case 'pause_or_resume_automation': {
        const action = args.action === 'resume' ? 'resume' : 'pause';
        const scope = args.scope === 'all_channels' ? 'all_channels' : 'channel';
        const cancelActiveJobs = args.cancel_active_jobs !== false;
        const result = pauseOrResumeAutomation(db, ownerUid, channel.id, {
          action,
          scope,
          cancelActiveJobs,
        });

        if (action === 'pause') {
          channel.agent_enabled = 0;
          channel.automation_mode = 'manual';
          if (scope === 'all_channels') {
            userSettings.automation_enabled = 0;
          }
          actions.push(
            `Paused ${scope === 'all_channels' ? 'all channel automation' : `"${channel.name}" automation`} and canceled ${result.canceled_jobs} queued/active job(s)`,
          );
        } else {
          channel.agent_enabled = 1;
          channel.automation_mode = 'auto';
          userSettings.automation_enabled = 1;
          actions.push(
            `Resumed Auto-Pilot for ${scope === 'all_channels' ? 'all active channels' : `"${channel.name}"`}`,
          );
        }

        return result;
      }

      default:
        return { error: `Unknown tool "${name}"` };
    }
  };

  return {
    executeTool,
    actions,
    getLatestAnalyticsSnapshot: () => latestAnalyticsSnapshot,
  };
}

function resolveAgentProviderAndModel(userSettings: ReturnType<typeof getOrInitUserSettings>) {
  const allowLegacyOllama = Boolean(config.enableLegacyOllama);
  const useGemini =
    !allowLegacyOllama ||
    (Boolean(config.geminiApiKey) && (userSettings.llm_provider === 'gemini' || !(userSettings.ollama_url || config.ollamaUrl)));
  const providerName: 'gemini' | 'ollama' = useGemini ? 'gemini' : 'ollama';
  const candidateGeminiModel = (userSettings.gemini_model || '').trim().replace(/^models\//, '');
  const enforceFreeTier = isGeminiFreeTierOnly(Boolean(userSettings.free_tier_only));
  const modelId =
    providerName === 'gemini'
      ? candidateGeminiModel && !isPaidOnlyGeminiModel(candidateGeminiModel)
        ? candidateGeminiModel
        : getDefaultGeminiAgentModel()
      : userSettings.ollama_model || config.ollamaModel || 'llama3.2';

  if (providerName === 'gemini') {
    if (!config.geminiApiKey) {
      throw new ProviderError(
        'Configure GEMINI_API_KEY in server environment secrets to talk to the AI Channel Manager.',
        503,
        'MISSING_GEMINI_KEY',
        false,
      );
    }
    if (enforceFreeTier && isPaidOnlyGeminiModel(modelId)) {
      throw new ProviderError(`Model "${modelId}" requires paid billing while All-Free Mode is active.`, 403, 'PAID_MODEL_BLOCKED', false);
    }
  }
  if (providerName === 'ollama') {
    const rawUrl = (userSettings.ollama_url || config.ollamaUrl || '').trim();
    if (!rawUrl || !modelId) {
      throw new ProviderError(
        'Configure GEMINI_API_KEY in Secrets or set your free Ollama URL & model in Settings to talk to the AI Channel Manager.',
        422,
        'NO_AGENT_PROVIDER',
        false,
      );
    }
    validateOllamaUrl(rawUrl);
  }
  return { providerName, modelId };
}

export async function runChannelAutomationAgent(
  db: Database.Database,
  ownerUid: string,
  params: {
    channelId: number;
    goal?: string;
    triggerType?: 'manual' | 'autonomous';
    allowAutoApprove?: boolean;
  },
): Promise<AgentRunResult> {
  const channel = db
    .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
    .get(params.channelId, ownerUid) as ChannelRow | undefined;
  if (!channel) {
    throw Object.assign(new Error('Channel profile not found for current user.'), { status: 404 });
  }

  const userSettings = getOrInitUserSettings(db, ownerUid);
  const goal = (params.goal || channel.agent_goal || '').trim()
    || `Audit channel "${channel.name}", research verified trending topics, draft fresh high-retention ${channel.platform === 'youtube' ? 'YouTube Shorts' : 'Instagram Reels'} with scene visuals & voiceover, and queue renders.`;
  const triggerType = params.triggerType || 'manual';

  const { providerName, modelId } = resolveAgentProviderAndModel(userSettings);

  const startedAt = nowIso();
  const runInsert = db
    .prepare(
      `INSERT INTO agent_runs (owner_uid, channel_id, trigger_type, provider, model, goal, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
    )
    .run(ownerUid, channel.id, triggerType, providerName, modelId, goal.slice(0, 500), startedAt);
  const runId = Number(runInsert.lastInsertRowid);

  const steps: AgentStepRecord[] = [];
  const { executeTool, actions } = createAgentToolset(db, ownerUid, channel, userSettings, {
    allowAutoApproveOverride: params.allowAutoApprove,
    triggerType,
  });

  const activeTraining = resolveEffectiveTrainingProfile(db, ownerUid, {
    channelId: channel.id,
    explicitProfileId: channel.training_profile_id,
  });
  const trainedBlock = buildTrainedPromptBlock(activeTraining);
  const initialPlanStatus = getChannelPlanQuota(db, ownerUid, channel);

  const systemInstruction = [
    'You are an autonomous AI Channel Growth & Production Manager running strictly by the channel plan on Free Tier.',
    `STRICT PLAN QUOTA: Channel allows ${initialPlanStatus.dailyLimit} video(s)/day. Current active pipeline: ${initialPlanStatus.activeInPipeline}, created today: ${initialPlanStatus.createdToday}, open slots right now: ${initialPlanStatus.openSlots}.`,
    'Follow user goals carefully using the available channel tools:',
    '1. First call audit_channel_state (and fetch_live_analytics if OAuth is connected) to inspect plan_quota, OAuth state, queue, and performance.',
    '2. CRITICAL PLAN RULE: NEVER create unnecessary or duplicate videos. If plan_quota.open_slots == 0, DO NOT call create_viral_video_drafts — only process any unrendered drafts, approvals, or eligible scheduled uploads.',
    '3. When plan_quota.open_slots > 0: call research_niche_trends if fresh on-plan ideas are needed, then call create_viral_video_drafts with count <= plan_quota.open_slots (which automatically filters off-plan/duplicate topics, compares candidate scripts, and saves ONLY the #1 best script), then call queue_voice_and_visual_renders with include_narration=true.',
    '4. Call approve_verified_drafts / schedule_ready_uploads when requested or permitted by channel policy (skip live upload scheduling if OAuth is disconnected or Simulation Mode is ON).',
    '5. Call pause_or_resume_automation if asked to pause/stop/resume ongoing or future video automation.',
    'Never fabricate stats or claim uploads ran if Simulation Mode is active. Finish with a crisp 2-4 sentence summary of real actions taken.',
    trainedBlock ? `\n${trainedBlock}` : '',
  ].filter(Boolean).join('\n');

  try {
    let finalSummary = '';
    let finalProvider: 'gemini' | 'ollama' = providerName;
    let finalModel = modelId;

    const runGeminiAutomationWithFallback = async (preferredModel: string): Promise<{ text: string; model: string }> => {
      const ai = getGeminiClient();
      if (!ai) {
        throw new ProviderError('GEMINI_API_KEY is not configured in server secrets.', 503, 'MISSING_GEMINI_KEY', false);
      }
      const enforceFreeTier = isGeminiFreeTierOnly(Boolean(userSettings.free_tier_only));
      assertGeminiQuotaAvailable(db);
      const agentReqId = createGeminiRequestId('agent');
      const candidateModels = buildGeminiFallbackChain(preferredModel, enforceFreeTier);
      if (!candidateModels.includes(preferredModel) && (!enforceFreeTier || !isPaidOnlyGeminiModel(preferredModel))) {
        candidateModels.unshift(preferredModel);
      }

      let lastErr: unknown = null;
      let hasMutatedInGemini = false;
      for (const candidateModel of candidateModels) {
        assertGeminiModelAllowed(candidateModel, { freeTierOnly: enforceFreeTier });
        const isHydrogen = candidateModel.toLowerCase().includes('gemini-4-hydrogen');
        const contents: Content[] = [
          {
            role: 'user',
            parts: [
              {
                text: `Channel ID: ${channel.id} ("${channel.name}", ${channel.platform}).\nCreator Goal: ${goal}\nExecute the required tool calls step-by-step and summarize the completed actions.`,
              },
            ],
          },
        ];

        let useMixedTools = isHydrogen && triggerType !== 'autonomous';
        let mutatedInAttempt = false;
        try {
          for (let turn = 0; turn < 6; turn++) {
            let response;
            let turnLatencyMs = 0;
            try {
              const callRes = await withGeminiRetry(
                'channel_agent_turn',
                () =>
                  ai.models.generateContent({
                    model: candidateModel,
                    contents,
                    config: {
                      systemInstruction,
                      tools: useMixedTools
                        ? [{ googleSearch: {} }, { functionDeclarations: CHANNEL_AGENT_DECLARATIONS }]
                        : [{ functionDeclarations: CHANNEL_AGENT_DECLARATIONS }],
                      ...(isHydrogen
                        ? {
                            thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
                            ...(useMixedTools ? { toolConfig: { includeServerSideToolInvocations: true } } : {}),
                          }
                        : {}),
                    },
                  }),
                { model: candidateModel, timeoutMs: Math.max(45000, config.geminiTimeoutMs) },
              );
              response = callRes.result;
              turnLatencyMs = callRes.latencyMs;
            } catch (firstErr) {
              if (useMixedTools) {
                useMixedTools = false;
                const retryRes = await withGeminiRetry(
                  'channel_agent_turn_fallback',
                  () =>
                    ai.models.generateContent({
                      model: candidateModel,
                      contents,
                      config: {
                        systemInstruction,
                        tools: [{ functionDeclarations: CHANNEL_AGENT_DECLARATIONS }],
                        ...(isHydrogen ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } } : {}),
                      },
                    }),
                  { model: candidateModel, timeoutMs: Math.max(45000, config.geminiTimeoutMs) },
                );
                response = retryRes.result;
                turnLatencyMs = retryRes.latencyMs;
              } else {
                throw firstErr;
              }
            }

            const usage = extractGeminiUsageMetadata(response);
            recordGeminiUsage({
              db,
              ownerUid,
              channelId: channel.id,
              model: candidateModel,
              operation: 'channel_agent',
              requestId: agentReqId,
              countedRequest: turn === 0,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              latencyMs: turnLatencyMs,
              status: 'ok',
              metadata: { turn, trigger_type: triggerType },
            });

            const candidateContent = response.candidates?.[0]?.content;
            if (candidateContent) {
              contents.push(candidateContent);
            }

            const fnCalls = response.functionCalls;
            if (!fnCalls || fnCalls.length === 0) {
              return {
                text: (response.text || '').trim() || `Completed channel automation run (${actions.length} action(s)).`,
                model: candidateModel,
              };
            }

            const functionResponseParts = [];
            for (const call of fnCalls) {
              const toolName = String(call.name || '');
              const toolArgs = (call.args || {}) as Record<string, unknown>;
              const toolResult = await executeTool(toolName, toolArgs);
              if (MUTATING_AGENT_TOOLS.has(toolName)) {
                mutatedInAttempt = true;
                hasMutatedInGemini = true;
              }
              steps.push({
                step: steps.length + 1,
                tool: toolName,
                args: toolArgs,
                resultSummary: JSON.stringify(toolResult).slice(0, 320),
                at: nowIso(),
              });
              functionResponseParts.push({
                functionResponse: {
                  ...(call.id ? { id: call.id } : {}),
                  name: toolName,
                  response: { output: toolResult },
                },
              });
            }
            contents.push({ role: 'user', parts: functionResponseParts });
          }
          return {
            text: `AI Agent finished ${steps.length} step(s): ${actions.join('; ') || 'audited channel'}.`,
            model: candidateModel,
          };
        } catch (err) {
          lastErr = err;
          if (err instanceof GeminiGatewayError) {
            if (
              err.code === 'INVALID_API_KEY' ||
              err.code === 'PAID_MODEL_BLOCKED' ||
              err.code === 'DAILY_QUOTA_EXCEEDED' ||
              err.code === 'DEPRECATED_MODEL_BLOCKED'
            ) {
              throw err;
            }
          }
          const classified = classifyGeminiApiError(err, candidateModel);
          if (classified.code === 'INVALID_API_KEY') {
            throw classified;
          }
          if (mutatedInAttempt || hasMutatedInGemini) {
            throw Object.assign(err instanceof Error ? err : new Error(classified.message), { mutatedBeforeFailure: true });
          }
        }
      }
      throw lastErr || new Error('Gemini channel agent models failed.');
    };

    const runOllamaAutomation = async (ollamaBaseUrl: string, ollamaModelId: string): Promise<{ text: string; model: string }> => {
      const auditResult = await executeTool('audit_channel_state', {});
      steps.push({
        step: steps.length + 1,
        tool: 'audit_channel_state',
        args: {},
        resultSummary: JSON.stringify(auditResult).slice(0, 320),
        at: nowIso(),
      });

      const plannerPrompt = [
        systemInstruction,
        `Channel Snapshot: ${JSON.stringify(auditResult)}`,
        `Creator Goal: ${goal}`,
        'Respond ONLY with JSON object: { "summary": string, "actions": Array<{ "tool": "fetch_live_analytics"|"research_niche_trends"|"optimize_channel_strategy"|"create_viral_video_drafts"|"queue_voice_and_visual_renders"|"approve_verified_drafts"|"schedule_ready_uploads"|"publish_or_schedule_by_analytics"|"pause_or_resume_automation", "args": object }> }',
      ].join('\n\n');

      const ollama = new OllamaProvider(ollamaBaseUrl, ollamaModelId);
      const { data: plan, model: usedModel } = await ollama.generateJson(
        'Respond only with a valid JSON action plan.',
        plannerPrompt,
        ollamaModelId,
      );

      const plannedActions = Array.isArray(plan.actions)
        ? (plan.actions as Array<{ tool?: string; args?: Record<string, unknown> }>).slice(0, 6)
        : [];
      for (const act of plannedActions) {
        if (!act?.tool || act.tool === 'audit_channel_state') continue;
        const result = await executeTool(act.tool, act.args || {});
        steps.push({
          step: steps.length + 1,
          tool: act.tool,
          args: act.args || {},
          resultSummary: JSON.stringify(result).slice(0, 320),
          at: nowIso(),
        });
      }
      return {
        text: String(plan.summary || `Completed ${steps.length} channel automation steps via ${usedModel}.`).slice(0, 1200),
        model: usedModel,
      };
    };

    const hasStepsMutated = () => steps.some((s) => MUTATING_AGENT_TOOLS.has(s.tool));

    if (providerName === 'gemini') {
      try {
        const res = await runGeminiAutomationWithFallback(modelId);
        finalSummary = res.text;
        finalProvider = 'gemini';
        finalModel = res.model;
      } catch (gemErr) {
        if (
          hasStepsMutated() ||
          (gemErr as { mutatedBeforeFailure?: boolean })?.mutatedBeforeFailure ||
          !config.enableLegacyOllama
        ) {
          throw gemErr;
        }
        const errCode = (gemErr as { code?: string })?.code;
        if (errCode === 'PAID_MODEL_BLOCKED' || errCode === 'DAILY_QUOTA_EXCEEDED' || errCode === 'DEPRECATED_MODEL_BLOCKED') {
          throw gemErr;
        }
        const fallbackOllamaUrl = (userSettings.ollama_url || config.ollamaUrl || '').trim();
        const fallbackOllamaModel = (userSettings.ollama_model || config.ollamaModel || 'llama3.2').trim();
        if (!fallbackOllamaUrl || !fallbackOllamaModel) throw gemErr;
        try {
          const res = await runOllamaAutomation(validateOllamaUrl(fallbackOllamaUrl), fallbackOllamaModel);
          finalSummary = res.text;
          finalProvider = 'ollama';
          finalModel = res.model;
        } catch {
          throw gemErr;
        }
      }
    } else {
      if (!config.enableLegacyOllama) {
        throw new ProviderError('Legacy Ollama runtime is disabled. Use Gemini Cloud mode.', 503, 'LEGACY_OLLAMA_DISABLED', false);
      }
      const ollamaUrl = validateOllamaUrl(userSettings.ollama_url || config.ollamaUrl);
      try {
        const res = await runOllamaAutomation(ollamaUrl, modelId);
        finalSummary = res.text;
        finalProvider = 'ollama';
        finalModel = res.model;
      } catch (ollamaErr) {
        if (hasStepsMutated()) {
          throw ollamaErr;
        }
        if (!config.geminiApiKey) throw ollamaErr;
        const fallbackGeminiModel = (userSettings.gemini_model || getDefaultGeminiAgentModel()).trim();
        try {
          const res = await runGeminiAutomationWithFallback(fallbackGeminiModel);
          finalSummary = res.text;
          finalProvider = 'gemini';
          finalModel = res.model;
        } catch {
          throw ollamaErr;
        }
      }
    }

    // Deterministic independent follow-through:
    // Strictly obeys channel plan quota (never creates extra videos past openSlots) while rendering/approving/scheduling existing work.
    const followPlanQuota = getChannelPlanQuota(db, ownerUid, channel);
    const unrenderedIds = (
      db
        .prepare(
          `SELECT cp.id FROM content_projects cp
           WHERE cp.owner_uid = ? AND cp.channel_id = ? AND cp.status IN ('draft', 'ready') AND cp.rendered_path IS NULL AND cp.staged_video_url IS NULL AND cp.approval_status != 'rejected'
             AND NOT EXISTS (
               SELECT 1 FROM publishing_jobs pj
               WHERE pj.content_id = cp.id AND pj.job_type IN ('render', 'retry_video') AND pj.status IN ('pending', 'running', 'rendering', 'generating')
             )
           ORDER BY cp.created_at DESC LIMIT ?`,
        )
        .all(ownerUid, channel.id, followPlanQuota.dailyLimit) as Array<{ id: number }>
    ).map((r) => r.id);

    if (unrenderedIds.length > 0) {
      const renderRes = await executeTool('queue_voice_and_visual_renders', {
        content_ids: unrenderedIds,
        include_narration: true,
      });
      steps.push({
        step: steps.length + 1,
        tool: 'queue_voice_and_visual_renders',
        args: { content_ids: unrenderedIds, include_narration: true },
        resultSummary: JSON.stringify(renderRes).slice(0, 320),
        at: nowIso(),
      });
    }

    if (triggerType === 'autonomous') {
      const postQuota = getChannelPlanQuota(db, ownerUid, channel);

      if (postQuota.openSlots > 0 && !steps.some((s) => s.tool === 'create_viral_video_drafts')) {
        try {
          const trRes = await executeTool('research_niche_trends', { auto_approve_verified: true });
          steps.push({
            step: steps.length + 1,
            tool: 'research_niche_trends',
            args: { auto_approve_verified: true },
            resultSummary: JSON.stringify(trRes).slice(0, 320),
            at: nowIso(),
          });
        } catch {
          // proceed with filtered brief topics if external RSS is temporarily unreachable
        }
        const draftRes = await executeTool('create_viral_video_drafts', { count: 1 });
        steps.push({
          step: steps.length + 1,
          tool: 'create_viral_video_drafts',
          args: { count: 1 },
          resultSummary: JSON.stringify(draftRes).slice(0, 320),
          at: nowIso(),
        });
        const createdIds = Array.isArray(draftRes.created_drafts)
          ? (draftRes.created_drafts as Array<{ id: number }>).map((d) => d.id)
          : [];
        if (createdIds.length > 0) {
          const queueRes = await executeTool('queue_voice_and_visual_renders', {
            content_ids: createdIds,
            include_narration: true,
          });
          steps.push({
            step: steps.length + 1,
            tool: 'queue_voice_and_visual_renders',
            args: { content_ids: createdIds, include_narration: true },
            resultSummary: JSON.stringify(queueRes).slice(0, 320),
            at: nowIso(),
          });
        }
      }

      const allowAutoApprove = isFullAutoPublishingAllowed(channel);
      if (allowAutoApprove) {
        const unapprovedCount = (
          db
            .prepare(
              "SELECT COUNT(*) as c FROM content_projects WHERE owner_uid = ? AND channel_id = ? AND approval_status = 'pending_review' AND status != 'canceled'",
            )
            .get(ownerUid, channel.id) as { c: number }
        ).c;
        if (unapprovedCount > 0) {
          const appRes = await executeTool('approve_verified_drafts', {});
          steps.push({
            step: steps.length + 1,
            tool: 'approve_verified_drafts',
            args: {},
            resultSummary: JSON.stringify(appRes).slice(0, 320),
            at: nowIso(),
          });
        }
      }

      const oauthRow = db
        .prepare('SELECT connected FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
        .get(channel.id, ownerUid) as { connected: number } | undefined;
      if (
        Boolean(oauthRow?.connected) &&
        Boolean(userSettings.automation_enabled) &&
        !Boolean(userSettings.simulation_mode) &&
        isFullAutoPublishingAllowed(channel)
      ) {
        const unscheduledCount = (
          db
            .prepare(
              `SELECT COUNT(*) as c FROM content_projects cp
               WHERE cp.owner_uid = ? AND cp.channel_id = ? AND cp.approval_status = 'approved'
                 AND cp.status = 'ready' AND (cp.rendered_path IS NOT NULL OR cp.staged_video_url IS NOT NULL)
                 AND (? != 'instagram' OR cp.staged_video_url IS NOT NULL OR ? = 's3')
                 AND NOT EXISTS (
                   SELECT 1 FROM publishing_jobs pj
                   WHERE pj.content_id = cp.id AND pj.job_type LIKE 'publish_%' AND pj.status IN ('pending', 'running', 'scheduled', 'published', 'failed')
                 )`,
            )
            .get(ownerUid, channel.id, channel.platform, config.mediaStorageProvider) as { c: number }
        ).c;
        if (unscheduledCount > 0) {
          const schedRes = await executeTool('schedule_ready_uploads', {
            max_to_schedule: Math.min(3, Math.max(1, channel.posts_per_day || 1)),
          });
          steps.push({
            step: steps.length + 1,
            tool: 'schedule_ready_uploads',
            args: { max_to_schedule: Math.min(3, Math.max(1, channel.posts_per_day || 1)) },
            resultSummary: JSON.stringify(schedRes).slice(0, 320),
            at: nowIso(),
          });
        }
      }
    }

    const doneAt = nowIso();
    db.prepare('UPDATE channels SET agent_last_run_at = ?, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
      doneAt,
      doneAt,
      channel.id,
      ownerUid,
    );
    db.prepare(
      `UPDATE agent_runs
       SET status = 'completed', provider = ?, model = ?, summary = ?, steps_json = ?, actions_json = ?, completed_at = ?
       WHERE id = ?`,
    ).run(finalProvider, finalModel, finalSummary.slice(0, 2000), JSON.stringify(steps), JSON.stringify(actions), doneAt, runId);

    addOwnerLog(db, ownerUid, 'ai-agent', `Agent run #${runId} completed (${finalProvider}:${finalModel}) for "${channel.name}": ${finalSummary.slice(0, 220)}`, channel.id);

    return {
      run_id: runId,
      channel_id: channel.id,
      provider: finalProvider,
      model: finalModel,
      status: 'completed',
      summary: finalSummary,
      steps,
      actions,
    };
  } catch (err) {
    const errMsg = redactSecrets(err);
    const failAt = nowIso();
    db.prepare(
      `UPDATE agent_runs
       SET status = 'failed', error = ?, steps_json = ?, actions_json = ?, completed_at = ?
       WHERE id = ?`,
    ).run(errMsg.slice(0, 800), JSON.stringify(steps), JSON.stringify(actions), failAt, runId);
    addOwnerLog(db, ownerUid, 'ai-agent', `Agent run #${runId} failed: ${errMsg.slice(0, 220)}`, channel.id, 'ERROR');
    throw err;
  }
}

function throwIfChatAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('Generation stopped by user.'), { name: 'AbortError', status: 499 });
  }
}

export interface AgentStreamEvent {
  type: 'status' | 'step' | 'text_delta' | 'done' | 'aborted' | 'error';
  message?: string;
  tool?: string;
  delta?: string;
  payload?: AgentChatResult;
}

export async function converseWithChannelAgent(
  db: Database.Database,
  ownerUid: string,
  params: {
    channelId: number;
    message: string;
    speakReply?: boolean;
    allowLivePublish?: boolean;
    allowAutoApprove?: boolean;
    ttsVoice?: string;
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
    onEvent?: (ev: AgentStreamEvent) => void;
  },
): Promise<AgentChatResult> {
  const cleanMessage = String(params.message || '').trim().slice(0, 4000);
  if (!cleanMessage) {
    throw Object.assign(new Error('Message cannot be empty.'), { status: 422 });
  }
  throwIfChatAborted(params.signal);

  const channel = db
    .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
    .get(params.channelId, ownerUid) as ChannelRow | undefined;
  if (!channel) {
    throw Object.assign(new Error('Channel profile not found for current user.'), { status: 404 });
  }

  const userSettings = getOrInitUserSettings(db, ownerUid);
  const { providerName, modelId } = resolveAgentProviderAndModel(userSettings);

  // Load recent conversation history BEFORE inserting current message so contents stay properly ordered
  const priorRows = db
    .prepare(
      `SELECT id, role, text, created_at
       FROM agent_messages
       WHERE owner_uid = ? AND channel_id = ?
       ORDER BY id DESC LIMIT 10`,
    )
    .all(ownerUid, channel.id) as Array<{ id: number; role: 'user' | 'agent'; text: string; created_at: string }>;
  priorRows.reverse();

  const userAt = nowIso();
  const userInsert = db
    .prepare(
      `INSERT INTO agent_messages (owner_uid, channel_id, role, text, actions_json, steps_json, analytics_json, provider, model, created_at)
       VALUES (?, ?, 'user', ?, '[]', '[]', '{}', '', '', ?)`,
    )
    .run(ownerUid, channel.id, cleanMessage, userAt);

  const userMessageObj: AgentChatMessage = {
    id: Number(userInsert.lastInsertRowid),
    channel_id: channel.id,
    role: 'user',
    text: cleanMessage,
    actions: [],
    steps: [],
    analytics: {},
    provider: '',
    model: '',
    created_at: userAt,
  };

  params.onEvent?.({ type: 'status', message: 'Auditing channel state...' });
  const steps: AgentStepRecord[] = [];
  const { executeTool, actions, getLatestAnalyticsSnapshot } = createAgentToolset(db, ownerUid, channel, userSettings, {
    allowAutoApproveOverride: isFullAutoPublishingAllowed(channel),
    allowLivePublish: Boolean(params.allowLivePublish),
    allowPlanOverride: true,
    triggerType: 'manual',
    fetchFn: params.fetchFn,
  });

  throwIfChatAborted(params.signal);
  // Always capture fresh state snapshot for accurate conversational grounding
  const snapshot = await executeTool('audit_channel_state', {});
  steps.push({
    step: 1,
    tool: 'audit_channel_state',
    args: {},
    resultSummary: JSON.stringify(snapshot).slice(0, 320),
    at: nowIso(),
  });

  const activeTraining = resolveEffectiveTrainingProfile(db, ownerUid, {
    channelId: channel.id,
    explicitProfileId: channel.training_profile_id,
  });
  const trainedBlock = buildTrainedPromptBlock(activeTraining);

  const systemInstruction = [
    `You are "${channel.name}"'s live AI Channel Manager. Talk warmly, clearly, and concisely in plain everyday English (like a smart creative partner, never robotic or jargon-heavy).`,
    `Active channel: "${channel.name}" (${channel.platform}), language: ${channel.language}, duration: ${channel.duration_seconds}s, daily limit: ${channel.posts_per_day}/day, publish window: ${channel.publish_window_start}–${channel.publish_window_end}.`,
    `Safety flags: simulation_mode=${Boolean(userSettings.simulation_mode)}, allow_live_publish_now=${Boolean(params.allowLivePublish)}, channel_auto_approve=${Boolean(channel.agent_auto_approve)}.`,
    'When the creator gives you a command (e.g. "check analytics", "make 2 videos about AI", "publish my ready video based on analytics", "pause all creation", "change tone to funny"):',
    '- Actually execute the matching tool(s) right away rather than only talking about them.',
    '- When asked to pause, stop, or resume ongoing/future creation or automation, call pause_or_resume_automation.',
    '- When asked to publish or optimize by analytics, call fetch_live_analytics and publish_or_schedule_by_analytics.',
    '- Never pretend a video was uploaded if Simulation Mode is ON or OAuth is disconnected — explain honestly in 1 clear sentence what happened and what button/setting to toggle next.',
    '- Keep replies natural, 2–4 short sentences, easy to listen to aloud when Voice Reply is enabled.',
    trainedBlock ? `\n${trainedBlock}` : '',
  ].filter(Boolean).join('\n');

  let replyText = '';
  let finalChatProvider: 'gemini' | 'ollama' = providerName;
  let finalChatModel = modelId;

  const runGeminiChatWithFallback = async (preferredModel: string): Promise<{ text: string; model: string }> => {
    const ai = new GoogleGenAI({
      apiKey: config.geminiApiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    const candidateModels = buildGeminiFallbackChain(preferredModel, Boolean(userSettings.free_tier_only));
    if (!candidateModels.includes(preferredModel) && (!userSettings.free_tier_only || !isPaidOnlyGeminiModel(preferredModel))) {
      candidateModels.unshift(preferredModel);
    }

    let lastErr: unknown = null;
    let hasMutatedInGemini = false;
    for (const candidateModel of candidateModels) {
      const isHydrogen = candidateModel.toLowerCase().includes('gemini-4-hydrogen');
      const contents: Content[] = [];
      for (const m of priorRows) {
        contents.push({
          role: m.role === 'user' ? 'user' : 'model',
          parts: [{ text: m.text }],
        });
      }
      contents.push({
        role: 'user',
        parts: [
          {
            text: `Live channel state: ${JSON.stringify(snapshot)}\n\nCreator message: ${cleanMessage}`,
          },
        ],
      });

      let useMixedTools = isHydrogen;
      let mutatedInAttempt = false;
      try {
        for (let turn = 0; turn < 6; turn++) {
          throwIfChatAborted(params.signal);
          params.onEvent?.({ type: 'status', message: turn === 0 ? `Thinking with ${candidateModel}...` : `Processing step ${turn + 1}...` });
          let response;
          try {
            response = await ai.models.generateContent({
              model: candidateModel,
              contents,
              config: {
                systemInstruction,
                tools: useMixedTools
                  ? [{ googleSearch: {} }, { functionDeclarations: CHANNEL_AGENT_DECLARATIONS }]
                  : [{ functionDeclarations: CHANNEL_AGENT_DECLARATIONS }],
                ...(params.signal ? { abortSignal: params.signal } : {}),
                ...(isHydrogen
                  ? {
                      thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
                      ...(useMixedTools ? { toolConfig: { includeServerSideToolInvocations: true } } : {}),
                    }
                  : {}),
              },
            });
          } catch (firstErr) {
            throwIfChatAborted(params.signal);
            if (useMixedTools) {
              useMixedTools = false;
              response = await ai.models.generateContent({
                model: candidateModel,
                contents,
                config: {
                  systemInstruction,
                  tools: [{ functionDeclarations: CHANNEL_AGENT_DECLARATIONS }],
                  ...(params.signal ? { abortSignal: params.signal } : {}),
                  ...(isHydrogen ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } } : {}),
                },
              });
            } else {
              throw firstErr;
            }
          }
          throwIfChatAborted(params.signal);

          const candidateContent = response.candidates?.[0]?.content;
          if (candidateContent) {
            contents.push(candidateContent);
          }

          const fnCalls = response.functionCalls;
          if (!fnCalls || fnCalls.length === 0) {
            return {
              text: (response.text || '').trim() || `Done! ${actions.slice(1).join('. ') || 'I checked your channel and everything is up to date.'}`,
              model: candidateModel,
            };
          }

          const functionResponseParts = [];
          for (const call of fnCalls) {
            throwIfChatAborted(params.signal);
            const toolName = String(call.name || '');
            params.onEvent?.({ type: 'step', tool: toolName, message: `Running ${toolName.replace(/_/g, ' ')}...` });
            if (toolName === 'audit_channel_state') {
              functionResponseParts.push({
                functionResponse: {
                  ...(call.id ? { id: call.id } : {}),
                  name: toolName,
                  response: { output: snapshot },
                },
              });
              continue;
            }
            const toolArgs = (call.args || {}) as Record<string, unknown>;
            const toolResult = await executeTool(toolName, toolArgs);
            if (MUTATING_AGENT_TOOLS.has(toolName)) {
              mutatedInAttempt = true;
              hasMutatedInGemini = true;
            }
            steps.push({
              step: steps.length + 1,
              tool: toolName,
              args: toolArgs,
              resultSummary: JSON.stringify(toolResult).slice(0, 320),
              at: nowIso(),
            });
            functionResponseParts.push({
              functionResponse: {
                ...(call.id ? { id: call.id } : {}),
                name: toolName,
                response: { output: toolResult },
              },
            });
          }
          contents.push({ role: 'user', parts: functionResponseParts });
        }
        return {
          text: `Done! ${actions.slice(1).join('. ') || 'I checked your channel and everything is up to date.'}`,
          model: candidateModel,
        };
      } catch (err) {
        if (params.signal?.aborted || (err as { name?: string })?.name === 'AbortError') {
          throw Object.assign(new Error('Generation stopped by user.'), { name: 'AbortError', status: 499 });
        }
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/401|403|API_KEY_INVALID|invalid api key/i.test(msg)) {
          throw err;
        }
        if (mutatedInAttempt || hasMutatedInGemini) {
          throw Object.assign(err instanceof Error ? err : new Error(msg), { mutatedBeforeFailure: true });
        }
      }
    }
    throw lastErr || new Error('Gemini live chat failed across available free-tier models.');
  };

  const runOllamaChat = async (ollamaBaseUrl: string, ollamaModelId: string): Promise<{ text: string; model: string }> => {
    throwIfChatAborted(params.signal);
    params.onEvent?.({ type: 'status', message: `Thinking with ${ollamaModelId}...` });
    const historyTranscript = priorRows
      .map((m) => `${m.role === 'user' ? 'Creator' : 'Manager'}: ${m.text}`)
      .join('\n');

    const plannerPrompt = [
      systemInstruction,
      historyTranscript ? `Recent conversation:\n${historyTranscript}` : '',
      `Live Channel State:\n${JSON.stringify(snapshot)}`,
      `Creator just said: "${cleanMessage}"`,
      'Respond ONLY with a JSON object: { "reply": string (clear friendly human reply), "actions": Array<{ "tool": "fetch_live_analytics"|"research_niche_trends"|"optimize_channel_strategy"|"create_viral_video_drafts"|"queue_voice_and_visual_renders"|"approve_verified_drafts"|"schedule_ready_uploads"|"publish_or_schedule_by_analytics"|"pause_or_resume_automation", "args": object }> }',
    ]
      .filter(Boolean)
      .join('\n\n');

    const ollama = new OllamaProvider(ollamaBaseUrl, ollamaModelId);
    const { data: parsed, model: usedModel } = await ollama.generateJson(
      'Respond only with a valid JSON object containing reply and actions.',
      plannerPrompt,
      ollamaModelId,
      params.signal,
    );
    throwIfChatAborted(params.signal);

    const planned = Array.isArray(parsed.actions)
      ? (parsed.actions as Array<{ tool?: string; args?: Record<string, unknown> }>).slice(0, 6)
      : [];
    for (const act of planned) {
      throwIfChatAborted(params.signal);
      if (!act?.tool || act.tool === 'audit_channel_state') continue;
      params.onEvent?.({ type: 'step', tool: act.tool, message: `Running ${act.tool.replace(/_/g, ' ')}...` });
      const toolResult = await executeTool(act.tool, act.args || {});
      steps.push({
        step: steps.length + 1,
        tool: act.tool,
        args: act.args || {},
        resultSummary: JSON.stringify(toolResult).slice(0, 320),
        at: nowIso(),
      });
    }
    return {
      text: String(parsed.reply || '').trim() || `Done! ${actions.slice(1).join('. ') || 'Channel checked.'}`,
      model: usedModel,
    };
  };

  const hasChatMutated = () => steps.some((s) => MUTATING_AGENT_TOOLS.has(s.tool));

  if (providerName === 'gemini') {
    try {
      const res = await runGeminiChatWithFallback(modelId);
      replyText = res.text;
      finalChatProvider = 'gemini';
      finalChatModel = res.model;
    } catch (gemErr) {
      throwIfChatAborted(params.signal);
      if (hasChatMutated() || (gemErr as { mutatedBeforeFailure?: boolean })?.mutatedBeforeFailure) {
        throw gemErr;
      }
      const fallbackOllamaUrl = (userSettings.ollama_url || config.ollamaUrl || '').trim();
      const fallbackOllamaModel = (userSettings.ollama_model || config.ollamaModel || 'llama3.2').trim();
      if (!fallbackOllamaUrl || !fallbackOllamaModel) throw gemErr;
      try {
        const res = await runOllamaChat(validateOllamaUrl(fallbackOllamaUrl), fallbackOllamaModel);
        replyText = res.text;
        finalChatProvider = 'ollama';
        finalChatModel = res.model;
      } catch (fallbackErr) {
        if (params.signal?.aborted || (fallbackErr as { name?: string })?.name === 'AbortError') {
          throw fallbackErr;
        }
        throw gemErr;
      }
    }
  } else {
    const ollamaUrl = validateOllamaUrl(userSettings.ollama_url || config.ollamaUrl);
    try {
      const res = await runOllamaChat(ollamaUrl, modelId);
      replyText = res.text;
      finalChatProvider = 'ollama';
      finalChatModel = res.model;
    } catch (ollamaErr) {
      throwIfChatAborted(params.signal);
      if (hasChatMutated()) {
        throw ollamaErr;
      }
      if (!config.geminiApiKey) throw ollamaErr;
      const fallbackGeminiModel = (userSettings.gemini_model || config.geminiAgentModel || 'gemini-4-hydrogen').trim();
      try {
        const res = await runGeminiChatWithFallback(fallbackGeminiModel);
        replyText = res.text;
        finalChatProvider = 'gemini';
        finalChatModel = res.model;
      } catch (fallbackErr) {
        if (params.signal?.aborted || (fallbackErr as { name?: string })?.name === 'AbortError') {
          throw fallbackErr;
        }
        throw ollamaErr;
      }
    }
  }

  throwIfChatAborted(params.signal);

  if (params.onEvent && replyText) {
    // Emit smooth chunked text deltas so clients see progressive response updates and can stop mid-stream
    const words = replyText.split(/(\s+)/);
    for (let i = 0; i < words.length; i += 6) {
      throwIfChatAborted(params.signal);
      params.onEvent({ type: 'text_delta', delta: words.slice(i, i + 6).join('') });
    }
  }

  const analyticsObj = getLatestAnalyticsSnapshot() || {};
  const visibleActions = actions.filter((a) => !a.startsWith('Audited channel state'));
  const agentAt = nowIso();
  const agentInsert = db
    .prepare(
      `INSERT INTO agent_messages (owner_uid, channel_id, role, text, actions_json, steps_json, analytics_json, provider, model, created_at)
       VALUES (?, ?, 'agent', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ownerUid,
      channel.id,
      replyText.slice(0, 3000),
      JSON.stringify(visibleActions),
      JSON.stringify(steps),
      JSON.stringify(analyticsObj),
      finalChatProvider,
      finalChatModel,
      agentAt,
    );

  const agentMessageObj: AgentChatMessage = {
    id: Number(agentInsert.lastInsertRowid),
    channel_id: channel.id,
    role: 'agent',
    text: replyText.slice(0, 3000),
    actions: visibleActions,
    steps,
    analytics: analyticsObj,
    provider: finalChatProvider,
    model: finalChatModel,
    created_at: agentAt,
  };

  let voiceAudio: { base64Audio: string; mimeType: 'audio/wav' } | null = null;
  if (params.speakReply) {
    throwIfChatAborted(params.signal);
    voiceAudio = await synthesizeShortVoiceReply(
      replyText,
      params.ttsVoice || userSettings.tts_voice,
      userSettings.tts_effect,
    );
  }

  addOwnerLog(db, ownerUid, 'ai-agent', `Live chat (${channel.name}, ${finalChatProvider}:${finalChatModel}): "${cleanMessage.slice(0, 80)}" -> ${visibleActions.length} action(s)`, channel.id);

  return {
    channel_id: channel.id,
    user_message: userMessageObj,
    agent_message: agentMessageObj,
    reply: agentMessageObj.text,
    actions: visibleActions,
    steps,
    analytics: Object.keys(analyticsObj).length > 0 ? analyticsObj : null,
    provider: finalChatProvider,
    model: finalChatModel,
    audio_base64: voiceAudio?.base64Audio || null,
    audio_mime: voiceAudio?.mimeType || null,
  };
}

let agentSweepRunning = false;

/**
 * Periodic autonomous channel check invoked gently in background when user opted in
 * (`(channels.agent_enabled = 1 OR channels.automation_mode = 'auto')` AND `user_settings.automation_enabled = 1`).
 */
export async function runDueChannelAgents(db: Database.Database): Promise<number> {
  if (agentSweepRunning || !db.open) return 0;
  agentSweepRunning = true;
  try {
    // Clean up stale orphaned 'running' agent runs older than 10 minutes
    const staleRunCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
    db.prepare(
      `UPDATE agent_runs SET status = 'failed', error = 'Interrupted before completion', completed_at = ?
       WHERE status = 'running' AND created_at < ?`,
    ).run(nowIso(), staleRunCutoff);

    const antiSpinCutoff = new Date(Date.now() - 60_000).toISOString();
    const failureCooldownCutoff = new Date(Date.now() - 15 * 60_000).toISOString();
    const dueChannels = db
      .prepare(
        `SELECT c.id, c.owner_uid, c.platform, c.posts_per_day, c.timezone, c.agent_goal, c.agent_auto_approve, c.approval_required, c.publishing_mode, c.automation_mode, c.agent_last_run_at
         FROM channels c
         JOIN user_settings us ON us.owner_uid = c.owner_uid
         WHERE c.active = 1
           AND us.automation_enabled = 1
           AND COALESCE(us.emergency_stop, 0) = 0
           AND (c.agent_enabled = 1 OR c.automation_mode = 'auto')
           AND (c.agent_last_run_at IS NULL OR c.agent_last_run_at <= ?)
           AND NOT EXISTS (
             SELECT 1 FROM agent_runs ar
             WHERE ar.channel_id = c.id
               AND ar.trigger_type = 'autonomous'
               AND ar.status = 'failed'
               AND ar.created_at > ?
           )
         ORDER BY COALESCE(c.agent_last_run_at, '') ASC
         LIMIT 20`,
      )
      .all(antiSpinCutoff, failureCooldownCutoff) as Array<{
        id: number;
        owner_uid: string;
        platform: 'youtube' | 'instagram';
        posts_per_day: number;
        timezone: string;
        agent_goal: string;
        agent_auto_approve: number;
        approval_required: number;
        publishing_mode: string;
        automation_mode: string;
        agent_last_run_at: string | null;
      }>;

    let executed = 0;
    for (const ch of dueChannels) {
      const planQuota = getChannelPlanQuota(db, ch.owner_uid, ch);

      const unrenderedDrafts = (
        db
          .prepare(
            `SELECT COUNT(*) as c FROM content_projects cp
             WHERE cp.channel_id = ? AND cp.owner_uid = ? AND cp.status IN ('draft', 'ready') AND cp.rendered_path IS NULL AND cp.staged_video_url IS NULL AND cp.approval_status != 'rejected'
               AND NOT EXISTS (
                 SELECT 1 FROM publishing_jobs pj
                 WHERE pj.content_id = cp.id AND pj.job_type IN ('render', 'retry_video') AND pj.status IN ('pending', 'running', 'rendering', 'generating')
               )`,
          )
          .get(ch.id, ch.owner_uid) as { c: number }
      ).c;

      const canAutoApprove = isFullAutoPublishingAllowed(ch);
      const unapprovedPending = canAutoApprove
        ? (
            db
              .prepare(
                "SELECT COUNT(*) as c FROM content_projects WHERE channel_id = ? AND owner_uid = ? AND approval_status = 'pending_review' AND status != 'canceled'",
              )
              .get(ch.id, ch.owner_uid) as { c: number }
          ).c
        : 0;

      const userSettings = getOrInitUserSettings(db, ch.owner_uid);
      const oauthAccount = db
        .prepare('SELECT connected FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
        .get(ch.id, ch.owner_uid) as { connected: number } | undefined;

      const canAutoSchedule = Boolean(
        oauthAccount?.connected &&
          userSettings.automation_enabled &&
          !userSettings.simulation_mode &&
          isFullAutoPublishingAllowed(ch) &&
          planQuota.publishedToday < planQuota.dailyLimit,
      );
      const unscheduledReady = canAutoSchedule
        ? (
            db
              .prepare(
                `SELECT COUNT(*) as c FROM content_projects cp
                 WHERE cp.channel_id = ? AND cp.owner_uid = ? AND cp.approval_status = 'approved'
                   AND cp.status = 'ready' AND (cp.rendered_path IS NOT NULL OR cp.staged_video_url IS NOT NULL)
                   AND (? != 'instagram' OR cp.staged_video_url IS NOT NULL OR ? = 's3')
                   AND NOT EXISTS (
                     SELECT 1 FROM publishing_jobs pj
                     WHERE pj.content_id = cp.id AND pj.job_type LIKE 'publish_%' AND pj.status IN ('pending', 'running', 'scheduled', 'published', 'failed')
                   )`,
              )
              .get(ch.id, ch.owner_uid, ch.platform, config.mediaStorageProvider) as { c: number }
          ).c
        : 0;

      const hasActionableWork = unrenderedDrafts > 0 || unapprovedPending > 0 || unscheduledReady > 0;
      if (planQuota.openSlots <= 0 && !hasActionableWork) {
        continue;
      }
      if (!hasActionableWork && ch.agent_last_run_at) {
        const lastRunMs = Date.parse(ch.agent_last_run_at);
        if (Number.isFinite(lastRunMs) && Date.now() - lastRunMs < 3 * 60_000) {
          continue;
        }
      }

      try {
        await runChannelAutomationAgent(db, ch.owner_uid, {
          channelId: ch.id,
          goal: ch.agent_goal,
          triggerType: 'autonomous',
          allowAutoApprove: canAutoApprove,
        });
        executed++;
        if (executed >= 2) break;
      } catch {
        // Error already logged in agent_runs & system_logs; 15m cooldown prevents log spam
      }
    }
    return executed;
  } finally {
    agentSweepRunning = false;
  }
}

