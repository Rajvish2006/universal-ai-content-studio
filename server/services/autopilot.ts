import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { config } from '../config.ts';
import { addOwnerLog, getOrInitUserSettings, nowIso } from '../db.ts';
import { isPaidOnlyGeminiModel, ProviderError } from './llm.ts';
import { getDefaultGeminiModel, isGeminiFreeTierOnly } from './geminiGateway.ts';
import { discoverNicheTrends, filterAndScoreTrendsForChannel } from './research.ts';
import { createDeterministicIdempotencyKey } from './publishing.ts';
import {
  addDaysToCalendarDate,
  getLocalDatePartsInTimezone,
  normalizeTimezone,
  parseHHMM,
  zonedLocalTimeToUtcDate,
} from './timezone.ts';

export type ContentFormatInput = 'short' | 'shorts' | 'long_video' | 'long_form' | 'storyteller';

export function resolveContentFormatSpec(params: {
  contentFormat?: string | null;
  channelFormat?: string | null;
  durationSeconds?: number | null;
  channelDurationSeconds?: number | null;
}): {
  contentFormat: 'shorts' | 'long_form' | 'storyteller';
  aspectRatio: '9:16' | '16:9';
  durationSeconds: number;
} {
  const raw = String(params.contentFormat || '').trim().toLowerCase();
  const chRaw = String(params.channelFormat || '').trim().toLowerCase();
  const reqDur = Number(params.durationSeconds || 0);
  let contentFormat: 'shorts' | 'long_form' | 'storyteller' = 'shorts';
  if (raw === 'long_video' || raw === 'long_form') {
    contentFormat = 'long_form';
  } else if (raw === 'storyteller') {
    contentFormat = 'storyteller';
  } else if (raw === 'short' || raw === 'shorts') {
    contentFormat = 'shorts';
  } else if (reqDur > 180) {
    contentFormat = 'long_form';
  } else if (chRaw === 'long_video' || chRaw === 'long_form') {
    contentFormat = 'long_form';
  } else if (chRaw === 'storyteller') {
    contentFormat = 'storyteller';
  }

  const aspectRatio: '9:16' | '16:9' = contentFormat === 'long_form' ? '16:9' : '9:16';
  const maxAllowed = contentFormat === 'shorts' ? 180 : 2400;
  const fallbackDur = contentFormat === 'long_form' ? 480 : Number(params.channelDurationSeconds || 35);
  const effectiveDur = reqDur > 0 ? reqDur : fallbackDur;
  const durationSeconds = Math.min(maxAllowed, Math.max(10, Math.round(effectiveDur)));
  return { contentFormat, aspectRatio, durationSeconds };
}

export interface PlanMonthInput {
  channelId: number;
  days: number;
  postsPerDay: number;
  rollingWindowDays?: number;
  waveLeadDays?: number;
  contentKind: string;
  contentBrief: string;
  contentFormat?: ContentFormatInput;
  timezone?: string;
  audience?: string;
  cta?: string;
  angle?: string;
  language?: string;
  tone?: string;
  durationSeconds?: number;
  subtitleStyle?: string;
  presenterMode?: 'auto' | 'character_only' | 'photo_first';
  trainingProfileId?: number | null;
  autoResearch: boolean;
  autoRender: boolean;
  includeNarration: boolean;
  autoPublish?: boolean;
  provider?: 'gemini' | 'ollama';
  model?: string;
}

export interface CreateBatchFromTrendsInput {
  channelId: number;
  trendIds: number[];
  postsPerDay?: number;
  rollingWindowDays?: number;
  waveLeadDays?: number;
  contentKind: string;
  contentFormat?: ContentFormatInput;
  timezone?: string;
  audience?: string;
  cta?: string;
  angle?: string;
  language?: string;
  tone?: string;
  durationSeconds?: number;
  subtitleStyle?: string;
  autoRender: boolean;
  includeNarration: boolean;
  autoPublish?: boolean;
  provider?: 'gemini' | 'ollama';
  model?: string;
}

export interface PlannedWaveSlot {
  slotIso: string;
  dayOffset: number;
  waveIndex: number;
  generateAt: string;
}

export function buildMonthScheduleSlots(params: {
  days: number;
  postsPerDay: number;
  publishWindowStart: string;
  publishWindowEnd: string;
  timezone?: string;
  startAt?: Date;
}): string[] {
  return buildRollingWaveSlots({
    ...params,
    rollingWindowDays: 3,
    waveLeadDays: 1,
  }).map((s) => s.slotIso);
}

export function buildRollingWaveSlots(params: {
  days: number;
  postsPerDay: number;
  rollingWindowDays?: number;
  waveLeadDays?: number;
  publishWindowStart: string;
  publishWindowEnd: string;
  timezone?: string;
  startAt?: Date;
}): PlannedWaveSlot[] {
  const days = Math.min(30, Math.max(1, Math.round(params.days || 30)));
  const postsPerDay = Math.min(3, Math.max(1, Math.round(params.postsPerDay || 1)));
  const rollingWindowDays = Math.min(7, Math.max(1, Math.round(params.rollingWindowDays || 3)));
  const waveLeadDays = Math.min(3, Math.max(1, Math.round(params.waveLeadDays || 1)));
  const maxItems = Math.min(30, days * postsPerDay);
  const timeZone = normalizeTimezone(params.timezone || 'UTC', 'UTC');

  const startClock = parseHHMM(params.publishWindowStart || '09:00', 9, 0);
  const endClock = parseHHMM(params.publishWindowEnd || '21:00', 21, 0);
  const startMinutes = startClock.hours * 60 + startClock.minutes;
  const endTotal = endClock.hours * 60 + endClock.minutes;
  const endMinutes = endTotal > startMinutes ? endTotal : startMinutes + 600;
  const span = Math.max(60, endMinutes - startMinutes);

  const base = params.startAt ? new Date(params.startAt) : new Date();
  const baseMs = base.getTime();
  const baseLocal = getLocalDatePartsInTimezone(base, timeZone);
  const slots: PlannedWaveSlot[] = [];

  for (let d = 0; d < days && slots.length < maxItems; d++) {
    const waveIndex = Math.floor(d / rollingWindowDays);
    const waveStartDay = waveIndex * rollingWindowDays;
    // Wave 0 runs immediately; Wave 1 (Days 4..6) triggers after 2 days (waveStartDay - waveLeadDays), etc.
    const triggerDelayDays = waveIndex === 0 ? 0 : Math.max(1, waveStartDay - waveLeadDays);
    const localCal = addDaysToCalendarDate(baseLocal.year, baseLocal.month, baseLocal.day, d);

    for (let p = 0; p < postsPerDay && slots.length < maxItems; p++) {
      const offsetMinutes = startMinutes + Math.round(((p + 0.5) / postsPerDay) * span);
      const slotHour = Math.floor(offsetMinutes / 60) % 24;
      const slotMinute = offsetMinutes % 60;
      const slotDate = zonedLocalTimeToUtcDate(
        {
          year: localCal.year,
          month: localCal.month,
          day: localCal.day,
          hour: slotHour,
          minute: slotMinute,
          second: 0,
        },
        timeZone,
      );
      if (slotDate.getTime() <= baseMs + 120_000) {
        slotDate.setTime(baseMs + (slots.length + 1) * 3_600_000);
      }

      const itemInWave = slots.length % (rollingWindowDays * postsPerDay);
      const generateAtMs =
        waveIndex === 0
          ? baseMs - 100 + itemInWave * 10
          : baseMs + triggerDelayDays * 86_400_000 + itemInWave * 1000;

      slots.push({
        slotIso: slotDate.toISOString(),
        dayOffset: d,
        waveIndex,
        generateAt: new Date(generateAtMs).toISOString(),
      });
    }
  }
  return slots;
}

function validateProviderConfigForBatch(
  userSettings: ReturnType<typeof getOrInitUserSettings>,
  providerOverride?: 'gemini' | 'ollama',
  modelOverride?: string,
) {
  const providerName = (providerOverride || userSettings.llm_provider || 'gemini') as 'gemini' | 'ollama';
  const modelId = (
    modelOverride ||
    (providerName === 'gemini'
      ? userSettings.gemini_model || getDefaultGeminiModel()
      : userSettings.ollama_model || config.ollamaModel)
  ).trim();

  if (providerName === 'gemini') {
    if (!config.geminiApiKey) {
      throw new ProviderError(
        'GEMINI_API_KEY is not configured in server secrets. Add it or configure an allowed AI provider.',
        503,
        'MISSING_GEMINI_KEY',
        false,
      );
    }
    if (!modelId) {
      throw new ProviderError(
        'Select a free-tier Gemini model (or set GEMINI_MODEL) before running the batch planner.',
        422,
        'MISSING_GEMINI_MODEL',
        false,
      );
    }
    if (isGeminiFreeTierOnly(Boolean(userSettings.free_tier_only)) && isPaidOnlyGeminiModel(modelId)) {
      throw new ProviderError(
        `Model "${modelId}" is paid-only while GEMINI_FREE_TIER_ONLY is active. Select a free-tier model.`,
        403,
        'PAID_MODEL_BLOCKED',
        false,
      );
    }
  } else {
    if (!config.enableLegacyOllama) {
      throw new ProviderError(
        'Legacy local Ollama runtime is disabled in this environment. Switch to Gemini Cloud AI.',
        503,
        'LEGACY_OLLAMA_DISABLED',
        false,
      );
    }
    const effectiveOllamaUrl = (userSettings.ollama_url || config.ollamaUrl || '').trim();
    if (!effectiveOllamaUrl || !modelId) {
      throw new ProviderError(
        'Configure your Ollama URL (e.g. https://...trycloudflare.com or http://127.0.0.1:11434) and model before running the Ollama planner.',
        422,
        'MISSING_OLLAMA_MODEL',
        false,
      );
    }
  }

  return { providerName, modelId };
}

function summarizeWaves(
  items: Array<{ waveIndex: number; generateAt: string; slotIso: string; contentId: number }>,
) {
  const byWave = new Map<
    number,
    { wave_index: number; generate_at: string; first_publish_at: string; last_publish_at: string; count: number; content_ids: number[] }
  >();
  for (const it of items) {
    const existing = byWave.get(it.waveIndex);
    if (!existing) {
      byWave.set(it.waveIndex, {
        wave_index: it.waveIndex,
        generate_at: it.generateAt,
        first_publish_at: it.slotIso,
        last_publish_at: it.slotIso,
        count: 1,
        content_ids: [it.contentId],
      });
    } else {
      existing.last_publish_at = it.slotIso;
      existing.count++;
      existing.content_ids.push(it.contentId);
    }
  }
  return Array.from(byWave.values()).sort((a, b) => a.wave_index - b.wave_index);
}

export async function planChannelMonth(
  db: Database.Database,
  ownerUid: string,
  input: PlanMonthInput,
) {
  const channel = db
    .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
    .get(input.channelId, ownerUid) as
    | {
        id: number;
        name: string;
        platform: 'youtube' | 'instagram';
        niche_id: number;
        language: string;
        audience: string;
        style: string;
        tone: string;
        duration_seconds: number;
        timezone?: string;
        publish_window_start: string;
        publish_window_end: string;
        posts_per_day: number;
        preferred_feed_url: string;
        subtitle_style?: string;
        automation_mode?: string;
        agent_auto_approve?: number;
        training_profile_id?: number | null;
        content_format?: string;
      }
    | undefined;

  if (!channel) {
    throw Object.assign(new Error('Channel profile not found for current user.'), { status: 404 });
  }

  const userSettings = getOrInitUserSettings(db, ownerUid);
  const { providerName, modelId } = validateProviderConfigForBatch(userSettings, input.provider, input.model);

  const effectiveTimezone = normalizeTimezone(input.timezone || channel.timezone || userSettings.timezone || 'UTC', 'UTC');
  const formatSpec = resolveContentFormatSpec({
    contentFormat: input.contentFormat,
    channelFormat: channel.content_format,
    durationSeconds: input.durationSeconds,
    channelDurationSeconds: channel.duration_seconds,
  });

  const storedContentFormat =
    formatSpec.contentFormat === 'long_form'
      ? 'long_video'
      : formatSpec.contentFormat === 'storyteller'
        ? 'storyteller'
        : 'short';

  const contentKind = input.contentKind.trim().slice(0, 80) || 'Educational Explainer';
  const contentBrief = input.contentBrief.trim().slice(0, 300);
  const subtitleStyle = (input.subtitleStyle || channel.subtitle_style || 'Bold').trim().slice(0, 40);
  const rollingWindowDays = Math.min(7, Math.max(1, Math.round(input.rollingWindowDays || 3)));
  const waveLeadDays = Math.min(3, Math.max(1, Math.round(input.waveLeadDays || 1)));
  const presenterMode = (
    ['auto', 'character_only', 'photo_first'].includes(String(input.presenterMode || ''))
      ? input.presenterMode
      : userSettings.presenter_mode || 'auto'
  ) as 'auto' | 'character_only' | 'photo_first';
  const effectiveTrainingProfileId =
    input.trainingProfileId !== undefined ? input.trainingProfileId : channel.training_profile_id ?? null;

  db.prepare(
    'UPDATE channels SET content_kind = ?, content_brief = ?, style = ?, subtitle_style = ?, posts_per_day = ?, content_format = ?, updated_at = ? WHERE id = ? AND owner_uid = ?',
  ).run(
    contentKind,
    contentBrief,
    contentKind,
    subtitleStyle,
    Math.min(3, Math.max(1, Math.round(input.postsPerDay || 1))),
    storedContentFormat,
    nowIso(),
    channel.id,
    ownerUid,
  );

  let researchedSources = 0;
  let researchErrors: string[] = [];
  if (input.autoResearch) {
    const researchResult = await discoverNicheTrends(
      db,
      ownerUid,
      channel.niche_id,
      channel.id,
      channel.preferred_feed_url || undefined,
      contentBrief || undefined,
    );
    researchedSources = researchResult.discovered;
    researchErrors = researchResult.errors || [];
  }

  const niche = db.prepare('SELECT name FROM niches WHERE id = ?').get(channel.niche_id) as { name: string } | undefined;
  const nicheName = niche?.name || 'General';

  const rawTrends = db
    .prepare(
      `SELECT id, topic, source_title, summary, published_at, fetched_at, verified, review_status
       FROM trends
       WHERE owner_uid = ? AND niche_id = ? AND review_status != 'rejected'
       ORDER BY verified DESC, fetched_at DESC LIMIT 30`,
    )
    .all(ownerUid, channel.niche_id) as Array<{
      id: number;
      topic: string;
      source_title: string;
      summary: string;
      published_at: string | null;
      fetched_at: string;
      verified: number;
      review_status: string;
    }>;

  const filteredTrends = filterAndScoreTrendsForChannel(rawTrends, {
    nicheName,
    contentKind,
    contentBrief,
    audience: input.audience || channel.audience,
  });
  const candidateTrends = filteredTrends.accepted;

  const slots = buildRollingWaveSlots({
    days: input.days,
    postsPerDay: input.postsPerDay,
    rollingWindowDays,
    waveLeadDays,
    publishWindowStart: channel.publish_window_start,
    publishWindowEnd: channel.publish_window_end,
    timezone: effectiveTimezone,
  });

  const batchId = `batch_${crypto.randomBytes(5).toString('hex')}`;
  const now = nowIso();
  const briefJson = JSON.stringify({
    content_kind: contentKind,
    content_format: formatSpec.contentFormat,
    aspect_ratio: formatSpec.aspectRatio,
    timezone: effectiveTimezone,
    audience: (input.audience || channel.audience || '').trim().slice(0, 200),
    cta: (input.cta || '').trim().slice(0, 200),
    angle: (input.angle || contentBrief || '').trim().slice(0, 300),
  });

  const autoPublish = input.autoPublish ?? (channel.automation_mode === 'auto' && Boolean(channel.agent_auto_approve));

  const insertProject = db.prepare(`
    INSERT INTO content_projects (
      owner_uid, channel_id, trend_id, title, hook, topic, language, duration_seconds, tone,
      script, description, hashtags_json, provider_name, model_id,
      approval_status, status, batch_id, scheduled_publish_at, auto_render, include_narration, auto_publish,
      subtitle_style, wave_index, generate_at, presenter_mode, training_profile_id, production_brief_json, content_format, aspect_ratio, created_at, updated_at
    ) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, '', '', '[]', ?, ?, 'pending_review', 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertJob = db.prepare(`
    INSERT INTO publishing_jobs (
      owner_uid, channel_id, content_id, job_type, status, stage, progress,
      scheduled_at, idempotency_key, history_json, created_at, updated_at
    ) VALUES (?, ?, ?, 'generate', ?, ?, 0, ?, ?, ?, ?, ?)
  `);

  const plannedItems: Array<{ waveIndex: number; generateAt: string; slotIso: string; contentId: number }> = [];
  const tx = db.transaction(() => {
    slots.forEach((slot, idx) => {
      const trend = candidateTrends.length > 0 ? candidateTrends[idx % candidateTrends.length] : null;
      const baseAngle = contentBrief || `${nicheName} insights`;
      const topic = trend
        ? `${trend.source_title || trend.topic} (${contentKind})`.slice(0, 280)
        : `Day ${slot.dayOffset + 1}: ${baseAngle} — ${contentKind} #${idx + 1}`.slice(0, 280);

      const projRes = insertProject.run(
        ownerUid,
        channel.id,
        trend ? trend.id : null,
        `Wave ${slot.waveIndex + 1} · Day ${slot.dayOffset + 1}: ${topic.slice(0, 80)}`,
        topic,
        (input.language || channel.language).slice(0, 40),
        formatSpec.durationSeconds,
        (input.tone || channel.tone || 'Clear and informative').slice(0, 80),
        providerName,
        modelId,
        batchId,
        slot.slotIso,
        input.autoRender ? 1 : 0,
        input.includeNarration ? 1 : 0,
        autoPublish ? 1 : 0,
        subtitleStyle,
        slot.waveIndex,
        slot.generateAt,
        presenterMode,
        effectiveTrainingProfileId,
        briefJson,
        storedContentFormat,
        formatSpec.aspectRatio,
        now,
        now,
      );
      const contentId = Number(projRes.lastInsertRowid);
      plannedItems.push({ waveIndex: slot.waveIndex, generateAt: slot.generateAt, slotIso: slot.slotIso, contentId });

      const jobStatus = slot.waveIndex === 0 ? 'pending' : 'scheduled';
      const jobStage = slot.waveIndex === 0 ? 'queued_wave_1' : `scheduled_wave_${slot.waveIndex + 1}`;
      insertJob.run(
        ownerUid,
        channel.id,
        contentId,
        jobStatus,
        jobStage,
        slot.generateAt,
        createDeterministicIdempotencyKey({
          ownerUid,
          channelId: channel.id,
          contentId,
          platform: channel.platform,
          jobType: 'generate',
          scheduledSlot: slot.generateAt || slot.slotIso,
        }),
        JSON.stringify([{ at: now, event: `Wave ${slot.waveIndex + 1}: generates at ${slot.generateAt}, publishes ${slot.slotIso}` }]),
        now,
        now,
      );
    });
  });
  tx();

  const waves = summarizeWaves(plannedItems);
  addOwnerLog(
    db,
    ownerUid,
    'autopilot',
    `Planned ${plannedItems.length} ${formatSpec.contentFormat} ${contentKind} video(s) across ${input.days} days in ${waves.length} rolling ${rollingWindowDays}-day wave(s) for "${channel.name}" (batch ${batchId}, tz=${effectiveTimezone}).`,
    channel.id,
  );

  return {
    batch_id: batchId,
    channel_id: channel.id,
    content_kind: contentKind,
    content_format: formatSpec.contentFormat,
    aspect_ratio: formatSpec.aspectRatio,
    timezone: effectiveTimezone,
    rolling_window_days: rollingWindowDays,
    total_planned: plannedItems.length,
    immediate_wave_count: waves[0]?.count || 0,
    waves,
    days: input.days,
    researched_sources: researchedSources,
    research_errors: researchErrors,
    content_ids: plannedItems.map((i) => i.contentId),
    slots: plannedItems.map((i) => i.slotIso),
  };
}

export async function createRollingBatchFromTrends(
  db: Database.Database,
  ownerUid: string,
  input: CreateBatchFromTrendsInput,
) {
  const uniqueIds = Array.from(new Set(input.trendIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))).slice(0, 30);
  if (uniqueIds.length === 0) {
    throw Object.assign(new Error('Select at least one research source to create a batch.'), { status: 422 });
  }

  const channel = db
    .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
    .get(input.channelId, ownerUid) as
    | {
        id: number;
        name: string;
        platform: 'youtube' | 'instagram';
        niche_id: number;
        language: string;
        audience: string;
        style: string;
        tone: string;
        duration_seconds: number;
        timezone?: string;
        publish_window_start: string;
        publish_window_end: string;
        posts_per_day: number;
        subtitle_style?: string;
        automation_mode?: string;
        agent_auto_approve?: number;
        content_format?: string;
      }
    | undefined;
  if (!channel) {
    throw Object.assign(new Error('Channel profile not found for current user.'), { status: 404 });
  }

  const placeholders = uniqueIds.map(() => '?').join(',');
  const trends = db
    .prepare(`SELECT * FROM trends WHERE owner_uid = ? AND id IN (${placeholders})`)
    .all(ownerUid, ...uniqueIds) as Array<{ id: number; topic: string; source_title: string; review_status: string }>;

  const validTrends = trends.filter((t) => t.review_status !== 'rejected');
  if (validTrends.length === 0) {
    throw Object.assign(new Error('No non-rejected selected sources were found for your account.'), { status: 422 });
  }

  const userSettings = getOrInitUserSettings(db, ownerUid);
  const { providerName, modelId } = validateProviderConfigForBatch(userSettings, input.provider, input.model);

  const effectiveTimezone = normalizeTimezone(input.timezone || channel.timezone || userSettings.timezone || 'UTC', 'UTC');
  const formatSpec = resolveContentFormatSpec({
    contentFormat: input.contentFormat,
    channelFormat: channel.content_format,
    durationSeconds: input.durationSeconds,
    channelDurationSeconds: channel.duration_seconds,
  });

  const storedContentFormat =
    formatSpec.contentFormat === 'long_form'
      ? 'long_video'
      : formatSpec.contentFormat === 'storyteller'
        ? 'storyteller'
        : 'short';

  const postsPerDay = Math.min(3, Math.max(1, Math.round(input.postsPerDay || channel.posts_per_day || 1)));
  const rollingWindowDays = Math.min(7, Math.max(1, Math.round(input.rollingWindowDays || 3)));
  const waveLeadDays = Math.min(3, Math.max(1, Math.round(input.waveLeadDays || 1)));
  const daysNeeded = Math.max(1, Math.ceil(validTrends.length / postsPerDay));

  const slots = buildRollingWaveSlots({
    days: daysNeeded,
    postsPerDay,
    rollingWindowDays,
    waveLeadDays,
    publishWindowStart: channel.publish_window_start,
    publishWindowEnd: channel.publish_window_end,
    timezone: effectiveTimezone,
  }).slice(0, validTrends.length);

  const contentKind = input.contentKind.trim().slice(0, 80) || 'News Breakdown';
  const subtitleStyle = (input.subtitleStyle || channel.subtitle_style || 'Bold').trim().slice(0, 40);
  const batchId = `batch_${crypto.randomBytes(5).toString('hex')}`;
  const now = nowIso();
  const briefJson = JSON.stringify({
    content_kind: contentKind,
    content_format: storedContentFormat,
    aspect_ratio: formatSpec.aspectRatio,
    timezone: effectiveTimezone,
    audience: (input.audience || channel.audience || '').trim().slice(0, 200),
    cta: (input.cta || '').trim().slice(0, 200),
    angle: (input.angle || '').trim().slice(0, 300),
  });

  const autoPublishFromTrends = input.autoPublish ?? (channel.automation_mode === 'auto' && Boolean(channel.agent_auto_approve));

  const insertProject = db.prepare(`
    INSERT INTO content_projects (
      owner_uid, channel_id, trend_id, title, hook, topic, language, duration_seconds, tone,
      script, description, hashtags_json, provider_name, model_id,
      approval_status, status, batch_id, scheduled_publish_at, auto_render, include_narration, auto_publish,
      subtitle_style, wave_index, generate_at, production_brief_json, content_format, aspect_ratio, created_at, updated_at
    ) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, '', '', '[]', ?, ?, 'pending_review', 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertJob = db.prepare(`
    INSERT INTO publishing_jobs (
      owner_uid, channel_id, content_id, job_type, status, stage, progress,
      scheduled_at, idempotency_key, history_json, created_at, updated_at
    ) VALUES (?, ?, ?, 'generate', ?, ?, 0, ?, ?, ?, ?, ?)
  `);

  const plannedItems: Array<{ waveIndex: number; generateAt: string; slotIso: string; contentId: number }> = [];
  const tx = db.transaction(() => {
    // Auto-approve any pending selected sources when explicitly queued by the user
    const approveStmt = db.prepare(
      "UPDATE trends SET review_status = 'approved', reviewed_at = COALESCE(reviewed_at, ?) WHERE id = ? AND owner_uid = ? AND review_status = 'pending'",
    );

    validTrends.forEach((trend, idx) => {
      approveStmt.run(now, trend.id, ownerUid);
      const slot = slots[idx];
      const topic = `${trend.source_title || trend.topic} (${contentKind})`.slice(0, 280);
      const projRes = insertProject.run(
        ownerUid,
        channel.id,
        trend.id,
        `Wave ${slot.waveIndex + 1} · ${topic.slice(0, 90)}`,
        topic,
        (input.language || channel.language).slice(0, 40),
        formatSpec.durationSeconds,
        (input.tone || channel.tone || 'Clear and informative').slice(0, 80),
        providerName,
        modelId,
        batchId,
        slot.slotIso,
        input.autoRender ? 1 : 0,
        input.includeNarration ? 1 : 0,
        autoPublishFromTrends ? 1 : 0,
        subtitleStyle,
        slot.waveIndex,
        slot.generateAt,
        briefJson,
        storedContentFormat,
        formatSpec.aspectRatio,
        now,
        now,
      );
      const contentId = Number(projRes.lastInsertRowid);
      plannedItems.push({ waveIndex: slot.waveIndex, generateAt: slot.generateAt, slotIso: slot.slotIso, contentId });

      const jobStatus = slot.waveIndex === 0 ? 'pending' : 'scheduled';
      const jobStage = slot.waveIndex === 0 ? 'queued_wave_1' : `scheduled_wave_${slot.waveIndex + 1}`;
      insertJob.run(
        ownerUid,
        channel.id,
        contentId,
        jobStatus,
        jobStage,
        slot.generateAt,
        createDeterministicIdempotencyKey({
          ownerUid,
          channelId: channel.id,
          contentId,
          platform: channel.platform,
          jobType: 'generate',
          scheduledSlot: slot.generateAt || slot.slotIso,
        }),
        JSON.stringify([{ at: now, event: `Source #${trend.id} · Wave ${slot.waveIndex + 1}: generates at ${slot.generateAt}` }]),
        now,
        now,
      );
    });
  });
  tx();

  const waves = summarizeWaves(plannedItems);
  addOwnerLog(
    db,
    ownerUid,
    'research_batch',
    `Created batch ${batchId} (${plannedItems.length} ${formatSpec.contentFormat} video(s) in ${waves.length} rolling ${rollingWindowDays}-day wave(s)) from approved research sources.`,
    channel.id,
  );

  return {
    batch_id: batchId,
    channel_id: channel.id,
    content_kind: contentKind,
    content_format: formatSpec.contentFormat,
    aspect_ratio: formatSpec.aspectRatio,
    timezone: effectiveTimezone,
    rolling_window_days: rollingWindowDays,
    total_planned: plannedItems.length,
    immediate_wave_count: waves[0]?.count || 0,
    waves,
    content_ids: plannedItems.map((i) => i.contentId),
    slots: plannedItems.map((i) => i.slotIso),
  };
}

export function cancelContentAndJobs(
  db: Database.Database,
  ownerUid: string,
  contentId: number,
  cancelRenderProcess: (jobId: number) => boolean,
) {
  const project = db
    .prepare('SELECT id, channel_id, status FROM content_projects WHERE id = ? AND owner_uid = ?')
    .get(contentId, ownerUid) as { id: number; channel_id: number; status: string } | undefined;
  if (!project) {
    throw Object.assign(new Error('Content project not found'), { status: 404 });
  }
  if (project.status === 'published') {
    throw Object.assign(new Error('Already published content cannot be canceled.'), { status: 409 });
  }

  const activeJobs = db
    .prepare("SELECT id FROM publishing_jobs WHERE content_id = ? AND owner_uid = ? AND status IN ('pending', 'running', 'scheduled')")
    .all(contentId, ownerUid) as Array<{ id: number }>;

  for (const job of activeJobs) {
    cancelRenderProcess(job.id);
  }

  const now = nowIso();
  const tx = db.transaction(() => {
    db.prepare(
      "UPDATE publishing_jobs SET status = 'canceled', stage = 'canceled', updated_at = ? WHERE content_id = ? AND owner_uid = ? AND status IN ('pending', 'running', 'scheduled')",
    ).run(now, contentId, ownerUid);
    db.prepare("UPDATE content_projects SET status = 'canceled', auto_publish = 0, updated_at = ? WHERE id = ? AND owner_uid = ?").run(
      now,
      contentId,
      ownerUid,
    );
  });
  tx();

  addOwnerLog(db, ownerUid, 'cancel', `Canceled content #${contentId} and ${activeJobs.length} active/queued job(s).`, project.channel_id);
  return { content_id: contentId, canceled_jobs: activeJobs.length, status: 'canceled' };
}

export function cancelBatchAndJobs(
  db: Database.Database,
  ownerUid: string,
  batchId: string,
  cancelRenderProcess: (jobId: number) => boolean,
) {
  const rows = db
    .prepare("SELECT id, channel_id, status FROM content_projects WHERE batch_id = ? AND owner_uid = ? AND status != 'published'")
    .all(batchId, ownerUid) as Array<{ id: number; channel_id: number; status: string }>;
  if (rows.length === 0) {
    throw Object.assign(new Error('No cancelable items found for this batch.'), { status: 404 });
  }

  const contentIds = rows.map((r) => r.id);
  const placeholders = contentIds.map(() => '?').join(',');
  const activeJobs = db
    .prepare(`SELECT id FROM publishing_jobs WHERE owner_uid = ? AND content_id IN (${placeholders}) AND status IN ('pending', 'running', 'scheduled')`)
    .all(ownerUid, ...contentIds) as Array<{ id: number }>;

  for (const job of activeJobs) {
    cancelRenderProcess(job.id);
  }

  const now = nowIso();
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE publishing_jobs SET status = 'canceled', stage = 'canceled', updated_at = ? WHERE owner_uid = ? AND content_id IN (${placeholders}) AND status IN ('pending', 'running', 'scheduled')`,
    ).run(now, ownerUid, ...contentIds);
    db.prepare(
      `UPDATE content_projects SET status = 'canceled', auto_publish = 0, updated_at = ? WHERE owner_uid = ? AND id IN (${placeholders}) AND status != 'published'`,
    ).run(now, ownerUid, ...contentIds);
  });
  tx();

  addOwnerLog(
    db,
    ownerUid,
    'cancel',
    `Canceled batch ${batchId}: ${rows.length} draft(s) and ${activeJobs.length} job(s) stopped.`,
    rows[0].channel_id,
  );
  return { batch_id: batchId, canceled_drafts: rows.length, canceled_jobs: activeJobs.length };
}
