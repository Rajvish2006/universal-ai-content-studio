import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type Database from 'better-sqlite3';
import { EXPORTS_DIR } from '../config.ts';
import { createNotification, nowIso } from '../db.ts';
import { asDbClient, type DbClient } from '../db/client.ts';
import { resolveSafePath } from '../security.ts';

const execFileAsync = promisify(execFile);

export interface QualityCheckIssue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface QualityGateResult {
  passed: boolean;
  checked_at: string;
  score: number;
  issues: QualityCheckIssue[];
  metadata: {
    file_size_bytes: number;
    duration_seconds: number | null;
    width: number | null;
    height: number | null;
    has_video_stream: boolean | null;
    has_audio_stream: boolean | null;
    subtitle_valid: boolean;
  };
}

async function probeVideoMetadata(filePath: string): Promise<{
  duration: number | null;
  width: number | null;
  height: number | null;
  hasVideo: boolean | null;
  hasAudio: boolean | null;
}> {
  const ffprobeBin = (process.env.FFPROBE_PATH || '').trim() || 'ffprobe';
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 10000 },
    );
    const parsed = JSON.parse(stdout || '{}') as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
    };
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const dur = parsed.format?.duration ? Number.parseFloat(parsed.format.duration) : null;
    return {
      duration: dur && Number.isFinite(dur) ? Math.round(dur * 10) / 10 : null,
      width: videoStream?.width ?? null,
      height: videoStream?.height ?? null,
      hasVideo: streams.length > 0 ? Boolean(videoStream) : null,
      hasAudio: streams.length > 0 ? Boolean(audioStream) : null,
    };
  } catch {
    return { duration: null, width: null, height: null, hasVideo: null, hasAudio: null };
  }
}

export async function runContentQualityGate(
  db: Database.Database | DbClient,
  ownerUid: string,
  contentId: number,
  options?: { persist?: boolean; notifyOnFail?: boolean },
): Promise<QualityGateResult> {
  const client = asDbClient(db);
  const project = await client.get<Record<string, unknown>>(
    'SELECT * FROM content_projects WHERE id = ? AND owner_uid = ?',
    [contentId, ownerUid],
  );

  if (!project) {
    throw Object.assign(new Error('Content project not found for quality check.'), { status: 404 });
  }

  const channel = await client.get<{ id: number; platform: 'youtube' | 'instagram'; niche_id: number; name: string }>(
    'SELECT id, platform, niche_id, name FROM channels WHERE id = ? AND owner_uid = ?',
    [Number(project.channel_id), ownerUid],
  );

  const issues: QualityCheckIssue[] = [];
  let fileSizeBytes = 0;
  let renderedPathOnDisk: string | null = null;
  if (project.rendered_path) {
    try {
      const candidate = resolveSafePath(EXPORTS_DIR, String(project.rendered_path));
      if (fs.existsSync(candidate)) {
        renderedPathOnDisk = candidate;
        fileSizeBytes = fs.statSync(candidate).size;
      }
    } catch {
      renderedPathOnDisk = null;
    }
  }

  const stagedUrl = String(project.staged_video_url || '').trim();
  if (!renderedPathOnDisk && !stagedUrl) {
    issues.push({
      code: 'MISSING_VIDEO_FILE',
      severity: 'error',
      message: 'No rendered MP4 file or staged bucket URL exists for this project.',
    });
  } else if (renderedPathOnDisk && fileSizeBytes === 0) {
    issues.push({
      code: 'CORRUPT_VIDEO_SIZE',
      severity: 'error',
      message: 'Rendered MP4 file is 0 bytes (empty).',
    });
  } else if (renderedPathOnDisk && fileSizeBytes < 1024) {
    issues.push({
      code: 'SMALL_VIDEO_SIZE',
      severity: 'warning',
      message: `Rendered MP4 file is unusually small (${fileSizeBytes} bytes).`,
    });
  }

  const probe = renderedPathOnDisk
    ? await probeVideoMetadata(renderedPathOnDisk)
    : { duration: null, width: null, height: null, hasVideo: null, hasAudio: null };

  if (probe.hasVideo === false) {
    issues.push({
      code: 'NO_VIDEO_STREAM',
      severity: 'error',
      message: 'FFprobe detected no valid video stream inside the exported MP4.',
    });
  }
  if (probe.hasAudio === false) {
    issues.push({
      code: 'NO_AUDIO_STREAM',
      severity: 'warning',
      message: 'Exported MP4 has no audio track.',
    });
  }

  const rawFormat = String(project.content_format || 'short').toLowerCase();
  const formatMode = rawFormat === 'long_video' || rawFormat === 'long_form' ? 'long_form' : rawFormat === 'storyteller' ? 'storyteller' : 'shorts';
  const expectedRatio = String(project.aspect_ratio || (formatMode === 'long_form' ? '16:9' : '9:16'));
  if (probe.width && probe.height) {
    if (expectedRatio === '9:16' && probe.width > probe.height) {
      issues.push({
        code: 'ASPECT_RATIO_MISMATCH',
        severity: 'error',
        message: `Expected vertical 9:16 framing, but MP4 dimensions are ${probe.width}x${probe.height}.`,
      });
    } else if (expectedRatio === '16:9' && probe.height > probe.width) {
      issues.push({
        code: 'ASPECT_RATIO_MISMATCH',
        severity: 'error',
        message: `Expected landscape 16:9 framing for long-form video, but MP4 dimensions are ${probe.width}x${probe.height}.`,
      });
    }
  }

  const actualDuration = probe.duration ?? Number(project.duration_seconds || 0);
  if (actualDuration < 5) {
    issues.push({
      code: 'DURATION_TOO_SHORT',
      severity: 'error',
      message: `Video duration (${actualDuration}s) is below the 5s minimum.`,
    });
  }
  if (channel?.platform === 'instagram' && actualDuration > 90 && formatMode === 'shorts') {
    issues.push({
      code: 'REEL_DURATION_WARNING',
      severity: 'warning',
      message: `Instagram Reels work best at <= 90s (current ${actualDuration}s).`,
    });
  }

  // Subtitles check
  let subtitleValid = false;
  if (project.subtitle_path) {
    try {
      const srtSafe = resolveSafePath(EXPORTS_DIR, String(project.subtitle_path));
      subtitleValid = fs.existsSync(srtSafe) && fs.readFileSync(srtSafe, 'utf8').trim().length > 10;
    } catch {
      subtitleValid = false;
    }
  }
  if (!subtitleValid && String(project.script || '').trim().length > 20) {
    subtitleValid = true;
  }
  if (!subtitleValid && String(project.subtitle_style || '').toLowerCase() !== 'none') {
    issues.push({
      code: 'MISSING_SUBTITLES',
      severity: 'warning',
      message: 'No valid SRT caption file or spoken script text was found.',
    });
  }

  // Metadata completeness & placeholder guard
  const title = String(project.title || '').trim();
  const description = String(project.description || '').trim();
  if (title.length < 4 || /\[title\]|\btbd\b|\bplaceholder\b/i.test(title)) {
    issues.push({
      code: 'INVALID_TITLE',
      severity: 'error',
      message: 'Video title is missing or contains placeholder text.',
    });
  }
  if (description.length < 20) {
    issues.push({
      code: 'WEAK_DESCRIPTION',
      severity: 'warning',
      message: 'Video description is very brief (< 20 characters).',
    });
  }

  // Duplicate check
  const recentDup = await client.get<{ id: number }>(
    `SELECT pp.id FROM published_posts pp
     JOIN content_projects cp ON cp.id = pp.content_id
     WHERE pp.owner_uid = ? AND pp.channel_id = ?
       AND (pp.content_id = ? OR LOWER(TRIM(cp.title)) = LOWER(TRIM(?)))
     LIMIT 1`,
    [ownerUid, Number(project.channel_id), contentId, title],
  );
  if (recentDup) {
    issues.push({
      code: 'DUPLICATE_PUBLISH',
      severity: 'error',
      message: 'A matching post or content ID has already been published on this channel.',
    });
  }

  // Asset rights verification: verify local assets on channel are authorized uploads (not external unlicensed rips)
  const unauthorizedAsset = await client.get<{ id: number; path: string; rights: string }>(
    `SELECT id, path, rights FROM media_assets
     WHERE owner_uid = ? AND channel_id = ?
       AND LOWER(TRIM(COALESCE(rights, ''))) IN ('unverified', 'unknown', 'restricted', 'copyrighted')
     LIMIT 1`,
    [ownerUid, Number(project.channel_id)],
  );
  if (unauthorizedAsset) {
    issues.push({
      code: 'UNVERIFIED_ASSET_RIGHTS',
      severity: 'error',
      message: `Asset "${path.basename(unauthorizedAsset.path)}" has rights="${unauthorizedAsset.rights}" (unverified licensing).`,
    });
  }

  const errorsCount = issues.filter((i) => i.severity === 'error').length;
  const warningsCount = issues.filter((i) => i.severity === 'warning').length;
  const passed = errorsCount === 0;
  const score = Math.max(0, 100 - errorsCount * 35 - warningsCount * 10);
  const checkedAt = nowIso();

  if (options?.persist !== false) {
    await client.run(
      `UPDATE content_projects
       SET quality_checked = ?, quality_issues_json = ?, updated_at = ?
       WHERE id = ? AND owner_uid = ?`,
      [passed ? 1 : 0, JSON.stringify(issues), checkedAt, contentId, ownerUid],
    );
  }

  if (!passed && options?.notifyOnFail !== false && !('dialect' in db)) {
    const firstErr = issues.find((i) => i.severity === 'error')?.message || 'Quality check failed.';
    createNotification(db, {
      ownerUid,
      tenantId: String(project.tenant_id || ''),
      severity: 'error',
      category: 'quality_gate',
      title: `Quality Gate blocked "${title || `#${contentId}`}"`,
      message: firstErr,
      channelId: Number(project.channel_id),
      contentId,
    });
  }

  return {
    passed,
    checked_at: checkedAt,
    score,
    issues,
    metadata: {
      file_size_bytes: fileSizeBytes,
      duration_seconds: probe.duration,
      width: probe.width,
      height: probe.height,
      has_video_stream: probe.hasVideo,
      has_audio_stream: probe.hasAudio,
      subtitle_valid: subtitleValid,
    },
  };
}
