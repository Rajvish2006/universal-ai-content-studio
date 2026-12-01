import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { config } from '../config.ts';
import { addOwnerLog, getOrInitUserSettings, nowIso } from '../db.ts';
import { isPaidOnlyGeminiModel, ProviderError } from './llm.ts';
import { discoverNicheTrends } from './research.ts';
import { createDeterministicIdempotencyKey } from './publishing.ts';

export interface PlanMonthInput {
  channelId: number;
  days: number;
  postsPerDay: number;
  contentKind: string;
  contentBrief: string;
  autoResearch: boolean;
  autoRender: boolean;
  includeNarration: boolean;
  provider?: 'gemini' | 'ollama';
  model?: string;
}

export function buildMonthScheduleSlots(params: {
  days: number;
  postsPerDay: number;
  publishWindowStart: string;
  publishWindowEnd: string;
  startAt?: Date;
}): string[] {
  const days = Math.min(30, Math.max(1, Math.round(params.days || 30)));
  const postsPerDay = Math.min(3, Math.max(1, Math.round(params.postsPerDay || 1)));
  const maxItems = Math.min(30, days * postsPerDay);

  const [startH, startM] = (params.publishWindowStart || '09:00').split(':').map((n) => Number(n) || 0);
  const [endH, endM] = (params.publishWindowEnd || '21:00').split(':').map((n) => Number(n) || 0);
  const startMinutes = startH * 60 + startM;
  const endMinutes = endH * 60 + endM > startMinutes ? endH * 60 + endM : startMinutes + 600;
  const span = Math.max(60, endMinutes - startMinutes);

  const base = params.startAt ? new Date(params.startAt) : new Date();
  const slots: string[] = [];

  for (let d = 0; d < days && slots.length < maxItems; d++) {
    for (let p = 0; p < postsPerDay && slots.length < maxItems; p++) {
      const slotDate = new Date(base);
      slotDate.setUTCDate(base.getUTCDate() + d);
      const offsetMinutes = startMinutes + Math.round(((p + 0.5) / postsPerDay) * span);
      slotDate.setUTCHours(Math.floor(offsetMinutes / 60) % 24, offsetMinutes % 60, 0, 0);
      if (slotDate.getTime() <= Date.now() + 120_000) {
        slotDate.setTime(Date.now() + (slots.length + 1) * 3_600_000);
      }
      slots.push(slotDate.toISOString());
    }
  }
  return slots;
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
        publish_window_start: string;
        publish_window_end: string;
        posts_per_day: number;
        preferred_feed_url: string;
      }
    | undefined;

  if (!channel) {
    throw Object.assign(new Error('Channel profile not found for current user.'), { status: 404 });
  }

  const userSettings = getOrInitUserSettings(db, ownerUid);
  const providerName = (input.provider || userSettings.llm_provider || 'gemini') as 'gemini' | 'ollama';
  const modelId = (
    input.model ||
    (providerName === 'gemini' ? userSettings.gemini_model || config.geminiModel : userSettings.ollama_model || config.ollamaModel)
  ).trim();

  if (providerName === 'gemini') {
    if (!config.geminiApiKey) {
      throw new ProviderError(
        'GEMINI_API_KEY is not configured in server secrets. Add it or switch to Local Ollama in Settings.',
        503,
        'MISSING_GEMINI_KEY',
        false,
      );
    }
    if (!modelId) {
      throw new ProviderError(
        'Select a free-tier Gemini model (or set GEMINI_MODEL) before running the 30-day planner.',
        422,
        'MISSING_GEMINI_MODEL',
        false,
      );
    }
    if (Boolean(userSettings.free_tier_only) && isPaidOnlyGeminiModel(modelId)) {
      throw new ProviderError(
        `Model "${modelId}" is paid-only while All-Free Mode is active. Select a free-tier model.`,
        403,
        'PAID_MODEL_BLOCKED',
        false,
      );
    }
  } else {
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

  const contentKind = input.contentKind.trim().slice(0, 80) || 'Educational Explainer';
  const contentBrief = input.contentBrief.trim().slice(0, 300);

  db.prepare(
    'UPDATE channels SET content_kind = ?, content_brief = ?, style = ?, posts_per_day = ?, updated_at = ? WHERE id = ? AND owner_uid = ?',
  ).run(
    contentKind,
    contentBrief,
    contentKind,
    Math.min(3, Math.max(1, Math.round(input.postsPerDay || 1))),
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

  const candidateTrends = db
    .prepare(
      `SELECT id, topic, source_title FROM trends
       WHERE owner_uid = ? AND niche_id = ? AND review_status != 'rejected'
       ORDER BY verified DESC, fetched_at DESC LIMIT 30`,
    )
    .all(ownerUid, channel.niche_id) as Array<{ id: number; topic: string; source_title: string }>;

  const slots = buildMonthScheduleSlots({
    days: input.days,
    postsPerDay: input.postsPerDay,
    publishWindowStart: channel.publish_window_start,
    publishWindowEnd: channel.publish_window_end,
  });

  const niche = db.prepare('SELECT name FROM niches WHERE id = ?').get(channel.niche_id) as { name: string } | undefined;
  const nicheName = niche?.name || 'General';
  const batchId = `batch_${crypto.randomBytes(5).toString('hex')}`;
  const now = nowIso();

  const insertProject = db.prepare(`
    INSERT INTO content_projects (
      owner_uid, channel_id, trend_id, title, hook, topic, language, duration_seconds, tone,
      script, description, hashtags_json, provider_name, model_id,
      approval_status, status, batch_id, scheduled_publish_at, auto_render, include_narration,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, '', '', '[]', ?, ?, 'pending_review', 'queued', ?, ?, ?, ?, ?, ?)
  `);

  const insertJob = db.prepare(`
    INSERT INTO publishing_jobs (
      owner_uid, channel_id, content_id, job_type, status, stage, progress,
      scheduled_at, idempotency_key, history_json, created_at, updated_at
    ) VALUES (?, ?, ?, 'generate', 'pending', 'queued', 0, ?, ?, ?, ?, ?)
  `);

  const createdIds: number[] = [];
  const tx = db.transaction(() => {
    slots.forEach((slotIso, idx) => {
      const trend = candidateTrends.length > 0 ? candidateTrends[idx % candidateTrends.length] : null;
      const baseAngle = contentBrief || `${nicheName} insights`;
      const topic = trend
        ? `${trend.source_title || trend.topic} (${contentKind})`.slice(0, 280)
        : `Day ${idx + 1}: ${baseAngle} — ${contentKind} #${idx + 1}`.slice(0, 280);

      const projRes = insertProject.run(
        ownerUid,
        channel.id,
        trend ? trend.id : null,
        `Queued Day ${idx + 1}: ${topic.slice(0, 90)}`,
        topic,
        channel.language,
        channel.duration_seconds || 35,
        channel.tone || 'Clear and informative',
        providerName,
        modelId,
        batchId,
        slotIso,
        input.autoRender ? 1 : 0,
        input.includeNarration ? 1 : 0,
        now,
        now,
      );
      const contentId = Number(projRes.lastInsertRowid);
      createdIds.push(contentId);

      // Stagger generation jobs slightly so background queue paces free-tier RPM cleanly
      const genAt = new Date(Date.now() + idx * 1000).toISOString();
      insertJob.run(
        ownerUid,
        channel.id,
        contentId,
        genAt,
        createDeterministicIdempotencyKey(`gen-${batchId}-${contentId}`),
        JSON.stringify([{ at: now, event: `Planned for ${slotIso} (${contentKind})` }]),
        now,
        now,
      );
    });
  });
  tx();

  addOwnerLog(
    db,
    ownerUid,
    'autopilot',
    `Planned ${createdIds.length} ${contentKind} video(s) across ${input.days} days for "${channel.name}" (batch ${batchId}).`,
    channel.id,
  );

  return {
    batch_id: batchId,
    channel_id: channel.id,
    content_kind: contentKind,
    total_planned: createdIds.length,
    days: input.days,
    researched_sources: researchedSources,
    research_errors: researchErrors,
    content_ids: createdIds,
    slots,
  };
}
