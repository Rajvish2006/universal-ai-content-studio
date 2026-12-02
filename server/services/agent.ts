import { GoogleGenAI, ThinkingLevel, Type, type Content, type FunctionDeclaration } from '@google/genai';
import type Database from 'better-sqlite3';
import { config, redactSecrets, validateOllamaUrl } from '../config.ts';
import { addOwnerLog, getOrInitUserSettings, nowIso } from '../db.ts';
import { createLlmProvider, extractJsonFromModelText, isPaidOnlyGeminiModel, ProviderError } from './llm.ts';
import { discoverNicheTrends } from './research.ts';
import { createDeterministicIdempotencyKey } from './publishing.ts';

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
];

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
  agent_enabled?: number;
  agent_goal?: string;
  agent_auto_approve?: number;
  active: number;
}

function createAgentToolset(
  db: Database.Database,
  ownerUid: string,
  channel: ChannelRow,
  userSettings: ReturnType<typeof getOrInitUserSettings>,
  allowAutoApproveOverride?: boolean,
) {
  const actions: string[] = [];
  const createdDraftIds: number[] = [];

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

        actions.push('Audited channel state, connected account, and queue');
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
            agent_auto_approve: Boolean(channel.agent_auto_approve || allowAutoApproveOverride),
          },
          oauth_connected: Boolean(account?.connected),
          account_label: account?.account_label || '',
          simulation_mode: Boolean(userSettings.simulation_mode),
          automation_enabled: Boolean(userSettings.automation_enabled),
          tts_provider: userSettings.tts_provider,
          drafts_summary: {
            total: drafts.length,
            drafts_needing_render: drafts.filter((d) => !d.rendered_path && d.status === 'draft').map((d) => d.id),
            ready_to_schedule: drafts
              .filter((d) => (d.rendered_path || d.staged_video_url) && d.approval_status === 'approved' && d.status !== 'published')
              .map((d) => d.id),
            recent: drafts.slice(0, 6).map((d) => ({
              id: d.id,
              title: d.title,
              status: d.status,
              approval_status: d.approval_status,
            })),
          },
          available_trends: trends,
          latest_analytics: latestAnalytics ? JSON.parse(latestAnalytics.metrics_json || '{}') : null,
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
          actions.push(`Optimized channel strategy (${updates.length - 1} field updates)`);
        }
        return { updated: updates.length > 0, channel_id: channel.id };
      }

      case 'create_viral_video_drafts': {
        const count = Math.min(3, Math.max(1, Math.round(Number(args.count) || 1)));
        const angle = typeof args.angle === 'string' ? args.angle.trim().slice(0, 300) : '';
        const cta = typeof args.cta === 'string' ? args.cta.trim().slice(0, 200) : 'Follow for daily updates!';
        const niche = db.prepare('SELECT name FROM niches WHERE id = ?').get(channel.niche_id) as { name: string } | undefined;
        const nicheName = niche?.name || 'General';

        const trends = db
          .prepare(
            `SELECT * FROM trends
             WHERE owner_uid = ? AND niche_id = ? AND review_status != 'rejected'
             ORDER BY review_status = 'approved' DESC, verified DESC, fetched_at DESC
             LIMIT 6`,
          )
          .all(ownerUid, channel.niche_id) as Array<{
            id: number;
            topic: string;
            source_title: string;
            source_url: string;
            publisher: string;
            published_at: string | null;
            summary: string;
            verified: number;
          }>;

        const llmProviderName = (userSettings.llm_provider || 'gemini') as 'gemini' | 'ollama';
        const effectiveModel =
          llmProviderName === 'gemini'
            ? userSettings.gemini_model || config.geminiModel || config.geminiAgentModel || 'gemini-4-hydrogen'
            : userSettings.ollama_model || config.ollamaModel;

        const provider = createLlmProvider(llmProviderName, {
          geminiModel: effectiveModel,
          ollamaUrl: userSettings.ollama_url || config.ollamaUrl,
          ollamaModel: effectiveModel,
        });

        const created: Array<{ id: number; title: string; claims_count: number }> = [];
        for (let i = 0; i < count; i++) {
          const trend = trends.length > 0 ? trends[i % trends.length] : null;
          const baseTopic = trend
            ? trend.source_title || trend.topic
            : `${channel.content_brief || nicheName} insight #${i + 1}`;

          const generated = await provider.generateDraft(
            {
              platform: channel.platform,
              niche: nicheName,
              topic: baseTopic.slice(0, 280),
              language: channel.language,
              audience: channel.audience || `Viewers interested in ${nicheName}`,
              durationSeconds: channel.duration_seconds || 35,
              tone: channel.tone || 'Clear and engaging',
              style: channel.content_kind || channel.style || 'Educational Explainer',
              cta,
              angle: angle || channel.content_brief || undefined,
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
            effectiveModel,
            { freeTierOnly: Boolean(userSettings.free_tier_only) },
          );

          const ts = nowIso();
          const briefJson = JSON.stringify({
            content_kind: channel.content_kind || channel.style,
            audience: channel.audience,
            cta,
            angle,
            created_by_agent: true,
          });
          const ins = db
            .prepare(
              `INSERT INTO content_projects (
                 owner_uid, channel_id, trend_id, title, hook, topic, language, duration_seconds, tone,
                 script, description, hashtags_json, scenes_json, claims_to_check_json, source_urls_json,
                 sourced_facts_json, creative_suggestions_json, provider_name, model_id,
                 subtitle_style, include_narration, production_brief_json, approval_status, status, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'pending_review', 'draft', ?, ?)`,
            )
            .run(
              ownerUid,
              channel.id,
              trend ? trend.id : null,
              generated.title,
              generated.hook,
              baseTopic.slice(0, 280),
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
              briefJson,
              ts,
              ts,
            );
          const id = Number(ins.lastInsertRowid);
          createdDraftIds.push(id);
          created.push({ id, title: generated.title, claims_count: generated.claims_to_check.length });
        }

        actions.push(`Drafted ${created.length} script(s) with synced scene visual queries`);
        return { created_drafts: created };
      }

      case 'queue_voice_and_visual_renders': {
        const includeNarration = args.include_narration !== false;
        const requestedIds = Array.isArray(args.content_ids)
          ? args.content_ids.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
          : [];

        const targetIds = requestedIds.length > 0
          ? requestedIds
          : createdDraftIds.length > 0
            ? createdDraftIds
            : (
                db
                  .prepare(
                    "SELECT id FROM content_projects WHERE channel_id = ? AND owner_uid = ? AND status = 'draft' AND rendered_path IS NULL ORDER BY created_at DESC LIMIT 3",
                  )
                  .all(channel.id, ownerUid) as Array<{ id: number }>
              ).map((r) => r.id);

        const queuedIds: number[] = [];
        const ts = nowIso();
        for (const cid of targetIds) {
          const exists = db
            .prepare("SELECT id, status FROM content_projects WHERE id = ? AND channel_id = ? AND owner_uid = ? AND status IN ('draft', 'failed')")
            .get(cid, channel.id, ownerUid) as { id: number; status: string } | undefined;
          if (!exists) continue;
          db.prepare(
            "UPDATE content_projects SET include_narration = ?, subtitle_style = ?, status = 'rendering', updated_at = ? WHERE id = ? AND owner_uid = ?",
          ).run(includeNarration ? 1 : 0, channel.subtitle_style || 'Bold', ts, cid, ownerUid);
          db.prepare(
            `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, attempts, idempotency_key, created_at, updated_at)
             VALUES (?, ?, ?, 'render', 'pending', 'queued_agent_render', 0, 0, ?, ?, ?)`,
          ).run(ownerUid, channel.id, cid, createDeterministicIdempotencyKey(`agent-render-${cid}`), ts, ts);
          queuedIds.push(cid);
        }

        actions.push(`Queued ${queuedIds.length} voice + relatable-visual MP4 render job(s)`);
        return { queued_content_ids: queuedIds, narration_enabled: includeNarration };
      }

      case 'approve_verified_drafts': {
        const allowApprove = Boolean(channel.agent_auto_approve || allowAutoApproveOverride);
        if (!allowApprove) {
          actions.push('Skipped auto-approval (human review gate active on this channel)');
          return {
            approved: 0,
            reason: 'Channel agent_auto_approve policy is disabled; drafts remain pending_review for human approval.',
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
                `SELECT id, claims_to_check_json, source_urls_json FROM content_projects WHERE owner_uid = ? AND channel_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
              )
              .all(ownerUid, channel.id, ...ids) as Array<{ id: number; claims_to_check_json: string; source_urls_json: string }>)
          : (db
              .prepare(
                "SELECT id, claims_to_check_json, source_urls_json FROM content_projects WHERE owner_uid = ? AND channel_id = ? AND approval_status = 'pending_review' AND status != 'canceled' ORDER BY created_at DESC LIMIT 5",
              )
              .all(ownerUid, channel.id) as Array<{ id: number; claims_to_check_json: string; source_urls_json: string }>);

        for (const r of rows) {
          db.prepare(
            "UPDATE content_projects SET approval_status = 'approved', approved_at = ?, updated_at = ? WHERE id = ? AND owner_uid = ?",
          ).run(now, now, r.id, ownerUid);
          approved++;
        }
        actions.push(`Approved ${approved} draft(s) under channel agent_auto_approve policy`);
        return { approved };
      }

      case 'schedule_ready_uploads': {
        if (userSettings.simulation_mode) {
          actions.push('Simulation Mode ON — skipped live platform scheduling');
          return {
            scheduled: 0,
            reason: 'Simulation Mode is enabled; disable Simulation Mode in Settings to schedule live uploads.',
          };
        }
        if (!userSettings.automation_enabled) {
          actions.push('Scheduled Automation OFF — videos remain ready for manual 1-click upload');
          return {
            scheduled: 0,
            reason: 'Scheduled Automation is paused in Settings; videos remain ready for upload.',
          };
        }
        const maxSched = Math.min(3, Math.max(1, Math.round(Number(args.max_to_schedule) || channel.posts_per_day || 1)));
        const ready = db
          .prepare(
            `SELECT id, rendered_path, staged_video_url, scheduled_publish_at
             FROM content_projects
             WHERE owner_uid = ? AND channel_id = ? AND approval_status = 'approved'
               AND status = 'ready' AND (rendered_path IS NOT NULL OR staged_video_url IS NOT NULL)
             ORDER BY created_at ASC LIMIT ?`,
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
              createDeterministicIdempotencyKey(`agent-pub-${channel.platform}-${r.id}`),
              now,
              now,
            );
          if (ins.changes > 0) scheduled++;
        }
        actions.push(`Scheduled ${scheduled} approved ready video(s) for ${channel.platform}`);
        return { scheduled, platform: channel.platform };
      }

      default:
        return { error: `Unknown tool "${name}"` };
    }
  };

  return { executeTool, actions };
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

  // Determine best Free-Tier provider/model
  const useGemini = Boolean(config.geminiApiKey) && (userSettings.llm_provider === 'gemini' || !(userSettings.ollama_url || config.ollamaUrl));
  const providerName: 'gemini' | 'ollama' = useGemini ? 'gemini' : 'ollama';
  const candidateGeminiModel = (userSettings.gemini_model || '').trim().replace(/^models\//, '');
  const modelId = providerName === 'gemini'
    ? (candidateGeminiModel && !isPaidOnlyGeminiModel(candidateGeminiModel) ? candidateGeminiModel : config.geminiAgentModel || 'gemini-4-hydrogen')
    : (userSettings.ollama_model || config.ollamaModel || 'llama3.2');

  if (providerName === 'gemini' && Boolean(userSettings.free_tier_only) && isPaidOnlyGeminiModel(modelId)) {
    throw new ProviderError(`Model "${modelId}" requires paid billing while All-Free Mode is active.`, 403, 'PAID_MODEL_BLOCKED', false);
  }
  if (providerName === 'ollama') {
    const rawUrl = (userSettings.ollama_url || config.ollamaUrl || '').trim();
    if (!rawUrl || !modelId) {
      throw new ProviderError(
        'Configure GEMINI_API_KEY in Secrets or set your free Ollama URL & model in Settings to run the AI Channel Agent.',
        422,
        'NO_AGENT_PROVIDER',
        false,
      );
    }
    validateOllamaUrl(rawUrl);
  }

  const startedAt = nowIso();
  const runInsert = db
    .prepare(
      `INSERT INTO agent_runs (owner_uid, channel_id, trigger_type, provider, model, goal, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
    )
    .run(ownerUid, channel.id, triggerType, providerName, modelId, goal.slice(0, 500), startedAt);
  const runId = Number(runInsert.lastInsertRowid);

  const steps: AgentStepRecord[] = [];
  const { executeTool, actions } = createAgentToolset(db, ownerUid, channel, userSettings, params.allowAutoApprove);

  const systemInstruction = [
    'You are an autonomous AI Channel Growth & Production Agent running on Free Tier.',
    'Follow user goals carefully using the available channel tools:',
    '1. First call audit_channel_state to inspect the channel setup, OAuth state, queue, and trends.',
    '2. If more fresh ideas are needed, call research_niche_trends.',
    '3. Only if beneficial for the goal, refine channel defaults via optimize_channel_strategy.',
    '4. Call create_viral_video_drafts (1-2 drafts) and then ALWAYS call queue_voice_and_visual_renders with include_narration=true so voiceover + relatable scene images are rendered automatically.',
    '5. Call approve_verified_drafts / schedule_ready_uploads when requested or permitted by channel policy.',
    'Never fabricate stats or claim uploads ran if Simulation Mode is active. Finish with a crisp 2-4 sentence summary of real actions taken.',
  ].join('\n');

  try {
    let finalSummary = '';

    if (providerName === 'gemini') {
      const ai = new GoogleGenAI({
        apiKey: config.geminiApiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const isHydrogen = modelId.toLowerCase().includes('gemini-4-hydrogen');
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

      let useMixedTools = isHydrogen;
      for (let turn = 0; turn < 6; turn++) {
        let response;
        try {
          response = await ai.models.generateContent({
            model: modelId,
            contents,
            config: {
              systemInstruction,
              tools: useMixedTools
                ? [{ googleSearch: {} }, { functionDeclarations: CHANNEL_AGENT_DECLARATIONS }]
                : [{ functionDeclarations: CHANNEL_AGENT_DECLARATIONS }],
              ...(isHydrogen
                ? {
                    thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
                    ...(useMixedTools ? { includeServerSideToolInvocations: true } : {}),
                  }
                : {}),
            },
          });
        } catch (firstErr) {
          if (useMixedTools) {
            useMixedTools = false;
            response = await ai.models.generateContent({
              model: modelId,
              contents,
              config: {
                systemInstruction,
                tools: [{ functionDeclarations: CHANNEL_AGENT_DECLARATIONS }],
                ...(isHydrogen ? { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } } : {}),
              },
            });
          } else {
            throw firstErr;
          }
        }

        const candidateContent = response.candidates?.[0]?.content;
        if (candidateContent) {
          contents.push(candidateContent);
        }

        const fnCalls = response.functionCalls;
        if (!fnCalls || fnCalls.length === 0) {
          finalSummary = (response.text || '').trim() || `Completed channel automation run (${actions.length} action(s)).`;
          break;
        }

        const functionResponseParts = [];
        for (const call of fnCalls) {
          const toolName = String(call.name || '');
          const toolArgs = (call.args || {}) as Record<string, unknown>;
          const toolResult = await executeTool(toolName, toolArgs);
          steps.push({
            step: steps.length + 1,
            tool: toolName,
            args: toolArgs,
            resultSummary: JSON.stringify(toolResult).slice(0, 320),
            at: nowIso(),
          });
          functionResponseParts.push({
            functionResponse: {
              name: toolName,
              response: { output: toolResult },
            },
          });
        }
        contents.push({ role: 'user', parts: functionResponseParts });
      }
      if (!finalSummary) {
        finalSummary = `AI Agent finished ${steps.length} step(s): ${actions.join('; ') || 'audited channel'}.`;
      }
    } else {
      // Ollama structured action loop (100% Free Local / Tunnel LLM)
      const ollamaUrl = validateOllamaUrl(userSettings.ollama_url || config.ollamaUrl);
      const auditResult = await executeTool('audit_channel_state', {});
      steps.push({
        step: 1,
        tool: 'audit_channel_state',
        args: {},
        resultSummary: JSON.stringify(auditResult).slice(0, 320),
        at: nowIso(),
      });

      const plannerPrompt = [
        systemInstruction,
        `Channel Snapshot: ${JSON.stringify(auditResult)}`,
        `Creator Goal: ${goal}`,
        'Respond ONLY with JSON object: { "summary": string, "actions": Array<{ "tool": "research_niche_trends"|"optimize_channel_strategy"|"create_viral_video_drafts"|"queue_voice_and_visual_renders"|"approve_verified_drafts"|"schedule_ready_uploads", "args": object }> }',
      ].join('\n\n');

      const res = await fetch(`${ollamaUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelId,
          messages: [
            { role: 'system', content: 'Respond only with a valid JSON action plan.' },
            { role: 'user', content: plannerPrompt },
          ],
          format: 'json',
          stream: false,
        }),
      });
      if (!res.ok) {
        throw new ProviderError(`Ollama agent planner failed with HTTP ${res.status}`, 502, 'PROVIDER_ERROR', true);
      }
      const body = (await res.json()) as { message?: { content?: string }; response?: string };
      const plan = extractJsonFromModelText(body.message?.content || body.response || '{}') as {
        summary?: string;
        actions?: Array<{ tool?: string; args?: Record<string, unknown> }>;
      };

      const plannedActions = Array.isArray(plan.actions) ? plan.actions.slice(0, 6) : [];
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
      finalSummary = String(plan.summary || `Completed ${steps.length} channel automation steps via ${modelId}.`).slice(0, 1200);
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
       SET status = 'completed', summary = ?, steps_json = ?, actions_json = ?, completed_at = ?
       WHERE id = ?`,
    ).run(finalSummary.slice(0, 2000), JSON.stringify(steps), JSON.stringify(actions), doneAt, runId);

    addOwnerLog(db, ownerUid, 'ai-agent', `Agent run #${runId} completed for "${channel.name}": ${finalSummary.slice(0, 220)}`, channel.id);

    return {
      run_id: runId,
      channel_id: channel.id,
      provider: providerName,
      model: modelId,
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

let agentSweepRunning = false;

/**
 * Periodic autonomous channel check invoked gently in background when user opted in
 * (`channels.agent_enabled = 1` AND `user_settings.automation_enabled = 1`).
 */
export async function runDueChannelAgents(db: Database.Database): Promise<number> {
  if (agentSweepRunning || !db.open) return 0;
  agentSweepRunning = true;
  try {
    const cutoff = new Date(Date.now() - 6 * 3_600_000).toISOString();
    const dueChannels = db
      .prepare(
        `SELECT c.id, c.owner_uid, c.agent_goal, c.agent_auto_approve
         FROM channels c
         JOIN user_settings us ON us.owner_uid = c.owner_uid
         WHERE c.active = 1
           AND c.agent_enabled = 1
           AND us.automation_enabled = 1
           AND (c.agent_last_run_at IS NULL OR c.agent_last_run_at <= ?)
         LIMIT 2`,
      )
      .all(cutoff) as Array<{ id: number; owner_uid: string; agent_goal: string; agent_auto_approve: number }>;

    let executed = 0;
    for (const ch of dueChannels) {
      const upcomingReady = (
        db
          .prepare(
            "SELECT COUNT(*) as c FROM content_projects WHERE channel_id = ? AND owner_uid = ? AND status IN ('draft', 'rendering', 'ready') AND approval_status != 'rejected'",
          )
          .get(ch.id, ch.owner_uid) as { c: number }
      ).c;
      if (upcomingReady >= 3) continue;

      try {
        await runChannelAutomationAgent(db, ch.owner_uid, {
          channelId: ch.id,
          goal: ch.agent_goal,
          triggerType: 'autonomous',
          allowAutoApprove: Boolean(ch.agent_auto_approve),
        });
        executed++;
      } catch {
        // Error already logged in agent_runs & system_logs
      }
    }
    return executed;
  } finally {
    agentSweepRunning = false;
  }
}
