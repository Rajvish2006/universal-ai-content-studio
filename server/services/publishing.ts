import fs from 'node:fs';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { config, EXPORTS_DIR, redactSecrets } from '../config.ts';
import { addOwnerLog, createNotification, getOrInitUserSettings, nowIso, recordUsageEntry } from '../db.ts';
import { resolveConfinedStudioFile, safeFetchExternalUrl } from '../security.ts';
import { ensureValidAccessToken } from './oauth.ts';
import { getMediaStorageStatus, isValidDefaultBucketUrl, uploadAndSignVideoForMeta } from './storage.ts';
import { runContentQualityGate } from './qualityGate.ts';
import { recordAuditLog } from './tenant.ts';
import {
  assertHumanPublishApproval,
  computePublishContentHash,
  PublishApprovalError,
} from './publishApproval.ts';

import { buildSrtSubtitles, getOwnerExportPath, mapLanguageToIso639 } from './media.ts';

export interface YouTubePublishOptions {
  privacyStatus?: 'private' | 'unlisted' | 'public';
  publishAt?: string | null;
  confirmLive?: boolean;
  confirmationText?: string;
  title?: string;
  captionText?: string;
  uploadSubtitles?: boolean;
  uploadThumbnail?: boolean;
  subtitleLanguage?: string;
  srtContent?: string;
  bypassQualityGate?: boolean;
}

export interface InstagramPublishOptions {
  caption?: string;
  shareToFeed?: boolean;
  confirmLive?: boolean;
  confirmationText?: string;
  includeSubtitlesInCaption?: boolean;
  bypassQualityGate?: boolean;
}

async function reconcileRecentYouTubeUpload(
  fetchFn: typeof fetch,
  accessToken: string,
  expectedTitle: string,
): Promise<{ videoId: string; videoUrl: string } | null> {
  try {
    const res = await fetchFn(
      `https://www.googleapis.com/youtube/v3/search?part=snippet&forMine=true&type=video&order=date&maxResults=5`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      items?: Array<{ id?: { videoId?: string }; snippet?: { title?: string; publishedAt?: string } }>;
    };
    const normTarget = expectedTitle.trim().toLowerCase();
    const tenMinAgo = Date.now() - 10 * 60_000;
    const match = (json.items || []).find((item) => {
      const titleMatch = (item.snippet?.title || '').trim().toLowerCase() === normTarget;
      const pubTime = item.snippet?.publishedAt ? Date.parse(item.snippet.publishedAt) : 0;
      return titleMatch && (!pubTime || pubTime >= tenMinAgo);
    });
    if (match?.id?.videoId) {
      return { videoId: match.id.videoId, videoUrl: `https://www.youtube.com/watch?v=${match.id.videoId}` };
    }
    return null;
  } catch {
    return null;
  }
}

async function reconcileRecentInstagramPost(
  fetchFn: typeof fetch,
  igUserId: string,
  accessToken: string,
  expectedCaptionPrefix: string,
  graphHost: 'graph.instagram.com' | 'graph.facebook.com' = 'graph.instagram.com',
): Promise<{ mediaId: string; permalink: string } | null> {
  try {
    const res = await fetchFn(
      `https://${graphHost}/${config.metaApiVersion}/${encodeURIComponent(
        igUserId,
      )}/media?fields=id,caption,permalink,timestamp&limit=5&access_token=${encodeURIComponent(accessToken)}`,
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      data?: Array<{ id?: string; caption?: string; permalink?: string; timestamp?: string }>;
    };
    const needle = expectedCaptionPrefix.trim().toLowerCase().slice(0, 60);
    const tenMinAgo = Date.now() - 10 * 60_000;
    const match = (json.data || []).find((item) => {
      const capOk = needle && (item.caption || '').trim().toLowerCase().startsWith(needle);
      const ts = item.timestamp ? Date.parse(item.timestamp) : 0;
      return capOk && (!ts || ts >= tenMinAgo);
    });
    if (match?.id) {
      return { mediaId: match.id, permalink: match.permalink || '' };
    }
    return null;
  } catch {
    return null;
  }
}

function appendJobEvent(db: Database.Database, jobId: number, ownerUid: string, message: string, progress?: number) {
  const row = db
    .prepare('SELECT logs_json, history_json FROM publishing_jobs WHERE id = ? AND owner_uid = ?')
    .get(jobId, ownerUid) as { logs_json: string; history_json: string } | undefined;
  if (!row) return;
  const logs = JSON.parse(row.logs_json || '[]') as string[];
  const history = JSON.parse(row.history_json || '[]') as Array<{ at: string; event: string }>;
  const ts = nowIso();
  const clean = redactSecrets(message);
  logs.push(`[${ts}] ${clean}`);
  history.push({ at: ts, event: clean });
  db.prepare(
    'UPDATE publishing_jobs SET logs_json = ?, history_json = ?, progress = COALESCE(?, progress), updated_at = ? WHERE id = ? AND owner_uid = ?',
  ).run(JSON.stringify(logs.slice(-40)), JSON.stringify(history.slice(-30)), progress ?? null, ts, jobId, ownerUid);
}

export async function publishToYouTube(
  db: Database.Database,
  ownerUid: string,
  contentId: number,
  options: YouTubePublishOptions,
  fetchFn: typeof fetch = fetch,
) {
  const userSettings = getOrInitUserSettings(db, ownerUid);
  const project = db
    .prepare('SELECT * FROM content_projects WHERE id = ? AND owner_uid = ?')
    .get(contentId, ownerUid) as
    | {
        id: number;
        channel_id: number;
        title: string;
        hook: string;
        script: string;
        description: string;
        caption_text: string;
        language: string;
        duration_seconds: number;
        hashtags_json: string;
        scenes_json: string;
        rendered_path: string | null;
        subtitle_path: string | null;
        scheduled_publish_at?: string | null;
        subtitle_style: string;
        approval_status: string;
        approved_by?: string | null;
        status: string;
      }
    | undefined;

  if (!project) throw Object.assign(new Error('Content project not found.'), { status: 404 });

  const channel = db
    .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
    .get(project.channel_id, ownerUid) as { id: number; platform: string; name: string } | undefined;
  if (!channel || channel.platform !== 'youtube') {
    throw Object.assign(new Error('This content draft is not assigned to a YouTube channel.'), { status: 422 });
  }

  const account = db
    .prepare('SELECT * FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
    .get(channel.id, ownerUid) as { connected: number; account_label: string; granted_scopes: string } | undefined;
  if (!account || !account.connected) {
    throw Object.assign(new Error('Connect this YouTube channel via OAuth before publishing.'), { status: 409 });
  }

  if (project.approval_status !== 'approved') {
    throw Object.assign(
      new Error('Content must be explicitly approved in Content Review before publishing.'),
      { status: 409 },
    );
  }

  let safeRenderedPath: string | null = null;
  if (project.rendered_path) {
    try {
      safeRenderedPath = resolveConfinedStudioFile(EXPORTS_DIR, project.rendered_path, { expectedOwnerUid: ownerUid });
    } catch {
      safeRenderedPath = null;
    }
  }
  if ((!safeRenderedPath || !fs.existsSync(safeRenderedPath)) && (project as { staged_video_url?: string | null }).staged_video_url) {
    const stagedUrl = String((project as { staged_video_url?: string | null }).staged_video_url || '');
    if (isValidDefaultBucketUrl(stagedUrl, ownerUid)) {
      const resp = await fetchFn(stagedUrl);
      if (resp.ok) {
        const dest = getOwnerExportPath(ownerUid, channel.id, project.id);
        fs.writeFileSync(dest, Buffer.from(await resp.arrayBuffer()));
        db.prepare('UPDATE content_projects SET rendered_path = ?, updated_at = ? WHERE id = ?').run(dest, nowIso(), project.id);
        safeRenderedPath = dest;
      }
    }
  }
  if (!safeRenderedPath || !fs.existsSync(safeRenderedPath)) {
    throw Object.assign(new Error('Render a vertical MP4 asset for this draft before publishing.'), { status: 409 });
  }

  const existingPost = db
    .prepare(
      'SELECT * FROM published_posts WHERE owner_uid = ? AND channel_id = ? AND content_id = ? AND platform = ?',
    )
    .get(ownerUid, channel.id, project.id, 'youtube') as
    | { platform_post_id: string; platform_url: string }
    | undefined;
  if (existingPost) {
    throw Object.assign(
      new Error(`Already published to YouTube (${existingPost.platform_url || existingPost.platform_post_id}).`),
      { status: 409 },
    );
  }

  const privacy = options.privacyStatus || 'private';
  if (!['private', 'unlisted', 'public'].includes(privacy)) {
    throw Object.assign(new Error('privacyStatus must be private, unlisted, or public.'), { status: 422 });
  }
  const publishAt = options.publishAt ? String(options.publishAt).trim() : null;
  if (publishAt) {
    const dt = new Date(publishAt);
    if (Number.isNaN(dt.getTime()) || dt.getTime() <= Date.now()) {
      throw Object.assign(new Error('Scheduled publishAt must be a valid future ISO timestamp.'), { status: 422 });
    }
    if (privacy !== 'private') {
      throw Object.assign(new Error('YouTube scheduled publishing requires privacyStatus="private" with publishAt.'), {
        status: 422,
      });
    }
  }

  // Emergency stop guard
  if ((userSettings as { emergency_stop?: number }).emergency_stop === 1) {
    throw Object.assign(new Error('Emergency Stop is active. Resume operations before publishing.'), { status: 423 });
  }

  // Simulation Mode guard — NEVER contacts YouTube upload endpoint
  if (userSettings.simulation_mode === 1) {
    addOwnerLog(
      db,
      ownerUid,
      'publisher',
      `Simulation mode active: YouTube upload for content #${project.id} was blocked before network call.`,
      channel.id,
    );
    return {
      status: 'simulation',
      uploaded: false,
      message: 'Simulation mode is enabled. No request was sent to YouTube.',
    };
  }

  if (!options.confirmLive) {
    throw Object.assign(
      new Error('Explicit user confirmation (confirm_live=true) is required before uploading to YouTube.'),
      { status: 400 },
    );
  }

  // Non-bypassable Stage 3D Review Mode gate: automated actors and missing/stale human ledger approvals are blocked.
  const ytApprovedBy = String(project.approved_by || '').trim().toLowerCase();
  if (ytApprovedBy && ['agent', 'worker:', 'system:', 'cron:'].some((p) => ytApprovedBy.startsWith(p))) {
    throw new PublishApprovalError(
      'NON_HUMAN_APPROVAL_BLOCKED',
      'Automated agent or worker approval cannot authorize a live YouTube upload in Review Mode.',
    );
  }
  const ytContentSha = computePublishContentHash({
    contentId: project.id,
    channelId: channel.id,
    platform: 'youtube',
    title: project.title,
    caption: project.caption_text || '',
    script: project.script || '',
    renderedPath: project.rendered_path || '',
  });
  assertHumanPublishApproval(db, {
    ownerUid,
    channelId: channel.id,
    contentId: project.id,
    platform: 'youtube',
    contentSha256: ytContentSha,
  });

  if (!options.bypassQualityGate) {
    const qg = await runContentQualityGate(db, ownerUid, project.id, { persist: true, notifyOnFail: true });
    if (!qg.passed) {
      const firstIssue = qg.issues.find((i) => i.severity === 'error')?.message || 'Failed quality check';
      throw Object.assign(new Error(`Quality Gate blocked YouTube publish: ${firstIssue}`), { status: 422 });
    }
  }

  if (!account.granted_scopes.includes('youtube.upload')) {
    throw Object.assign(
      new Error('Connected YouTube account is missing the youtube.upload permission scope. Reconnect via OAuth.'),
      { status: 403 },
    );
  }

  const { accessToken } = await ensureValidAccessToken(db, ownerUid, channel.id);
  const stat = fs.statSync(safeRenderedPath);
  const hashtags = (JSON.parse(project.hashtags_json || '[]') as string[])
    .map((h) => h.replace(/^#/, ''))
    .filter(Boolean)
    .slice(0, 15);

  const now = nowIso();
  const idempotencyKey = createDeterministicIdempotencyKey({
    ownerUid,
    channelId: channel.id,
    contentId: project.id,
    platform: 'youtube',
    jobType: 'publish_youtube',
    scheduledSlot: project.scheduled_publish_at || 'manual',
  });

  const claimTx = db.transaction((): number => {
    const existingPost = db
      .prepare('SELECT platform_post_id FROM published_posts WHERE owner_uid = ? AND channel_id = ? AND content_id = ? AND platform = ?')
      .get(ownerUid, channel.id, project.id, 'youtube') as { platform_post_id: string } | undefined;
    if (existingPost?.platform_post_id) {
      throw Object.assign(new Error(`Duplicate upload blocked; video ${existingPost.platform_post_id} already uploaded.`), {
        status: 409,
      });
    }

    const existingJob = db
      .prepare('SELECT id, status, platform_post_id, platform_url FROM publishing_jobs WHERE idempotency_key = ?')
      .get(idempotencyKey) as
      | { id: number; status: string; platform_post_id: string | null; platform_url: string | null }
      | undefined;

    if (existingJob?.status === 'published' && existingJob.platform_post_id) {
      throw Object.assign(new Error(`Duplicate upload blocked; video ${existingJob.platform_post_id} already uploaded.`), {
        status: 409,
      });
    }
    if (existingJob?.status === 'running' || existingJob?.status === 'uploading') {
      throw Object.assign(new Error('Upload already in progress by another worker; duplicate publish blocked.'), {
        status: 409,
      });
    }
    if (existingJob) {
      const claim = db
        .prepare(
          `UPDATE publishing_jobs
           SET status = 'uploading', stage = 'youtube_resumable_init', error = NULL, attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND status NOT IN ('running', 'uploading', 'published')`,
        )
        .run(now, existingJob.id);
      if (claim.changes === 0) {
        throw Object.assign(new Error('Upload already claimed by another worker.'), { status: 409 });
      }
      return existingJob.id;
    }

    const ins = db
      .prepare(
        `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, attempts, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, 'publish_youtube', 'uploading', 'youtube_resumable_init', 5, 1, ?, ?, ?)`,
      )
      .run(ownerUid, channel.id, project.id, idempotencyKey, now, now);
    if (ins.changes === 0) {
      throw Object.assign(new Error('Upload already claimed by another worker.'), { status: 409 });
    }
    return Number(ins.lastInsertRowid);
  });

  const jobId = claimTx();

  try {
    appendJobEvent(db, jobId, ownerUid, `Initiating YouTube resumable upload (${privacy})...`, 10);

    const videoTitle = (options.title || project.title || 'AI Short').trim().slice(0, 100);
    const defaultDescription = `${project.description || ''}\n\n${hashtags.map((h) => `#${h}`).join(' ')}`.trim();
    const finalDescription = (options.captionText || project.caption_text || defaultDescription).trim().slice(0, 5000);
    const isoLang = mapLanguageToIso639(options.subtitleLanguage || project.language);

    const metadata = {
      snippet: {
        title: videoTitle,
        description: finalDescription,
        tags: hashtags,
        categoryId: '22',
        defaultLanguage: isoLang,
        defaultAudioLanguage: isoLang,
      },
      status: {
        privacyStatus: privacy,
        ...(publishAt ? { publishAt } : {}),
        selfDeclaredMadeForKids: false,
      },
    };

    const initRes = await fetchFn(
      'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Length': String(stat.size),
          'X-Upload-Content-Type': 'video/mp4',
        },
        body: JSON.stringify(metadata),
      },
    );

    if (!initRes.ok) {
      const errText = redactSecrets(await initRes.text().catch(() => ''));
      throw Object.assign(new Error(`YouTube upload initiation failed (${initRes.status}): ${errText.slice(0, 260)}`), {
        status: initRes.status === 403 ? 403 : 502,
      });
    }

    const uploadUrl = initRes.headers.get('location');
    if (!uploadUrl) {
      throw new Error('YouTube did not return a resumable upload Location header.');
    }

    appendJobEvent(db, jobId, ownerUid, `Uploading ${stat.size} bytes to YouTube resumable session...`, 35);

    const fileBuffer = fs.readFileSync(safeRenderedPath);
    const chunkSize = 4 * 1024 * 1024; // 4 MiB chunks
    let offset = 0;
    let uploadedJson: { id?: string } | null = null;

    while (offset < fileBuffer.length) {
      const end = Math.min(offset + chunkSize, fileBuffer.length);
      const chunk = fileBuffer.subarray(offset, end);
      const putRes = await fetchFn(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Length': String(chunk.length),
          'Content-Range': `bytes ${offset}-${end - 1}/${fileBuffer.length}`,
          'Content-Type': 'video/mp4',
        },
        body: chunk,
      });

      if (putRes.status === 308) {
        offset = end;
        const pct = Math.min(92, 35 + Math.round((offset / fileBuffer.length) * 57));
        appendJobEvent(db, jobId, ownerUid, `Uploaded ${offset}/${fileBuffer.length} bytes`, pct);
        continue;
      }

      if (putRes.ok) {
        uploadedJson = (await putRes.json()) as { id?: string };
        offset = fileBuffer.length;
        break;
      }

      const errBody = redactSecrets(await putRes.text().catch(() => ''));
      throw new Error(`YouTube chunk upload failed (${putRes.status}): ${errBody.slice(0, 260)}`);
    }

    const videoId = uploadedJson?.id;
    if (!videoId) {
      throw new Error('YouTube upload completed without returning a video ID.');
    }

    // Optional native .srt Closed Caption track upload (in addition to burned-in MP4 captions)
    let captionTrackUploaded = false;
    let captionTrackNote = 'Burned-in captions included in video.';
    if (options.uploadSubtitles !== false) {
      let srtText = (options.srtContent || '').trim();
      if (!srtText && project.subtitle_path) {
        try {
          const safeSrtPath = resolveConfinedStudioFile(EXPORTS_DIR, project.subtitle_path, { expectedOwnerUid: ownerUid });
          if (fs.existsSync(safeSrtPath)) srtText = fs.readFileSync(safeSrtPath, 'utf8');
        } catch {
          // fall through to generated SRT
        }
      }
      if (!srtText && (project.script || project.hook || project.title)) {
        srtText = buildSrtSubtitles({
          duration: project.duration_seconds || 35,
          title: project.title,
          hook: project.hook,
          scriptText: project.script,
          suggestedScenes: JSON.parse(project.scenes_json || '[]'),
        });
      }

      const canUploadCaptions =
        account.granted_scopes.includes('youtube.force-ssl') || account.granted_scopes.includes('youtubepartner');
      if (srtText && canUploadCaptions) {
        try {
          appendJobEvent(db, jobId, ownerUid, `Uploading .srt Closed Captions (${isoLang}) to YouTube...`, 95);
          const boundary = `cc_${crypto.randomBytes(12).toString('hex')}`;
          const captionSnippet = JSON.stringify({
            snippet: {
              videoId,
              language: isoLang,
              name: `${options.subtitleLanguage || project.language || 'English'} Captions`,
              isDraft: false,
            },
          });
          const multipartBody =
            `--${boundary}\r\n` +
            `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
            `${captionSnippet}\r\n` +
            `--${boundary}\r\n` +
            `Content-Type: application/x-subrip; charset=UTF-8\r\n\r\n` +
            `${srtText}\r\n` +
            `--${boundary}--`;
          const capRes = await fetchFn(
            'https://www.googleapis.com/upload/youtube/v3/captions?uploadType=multipart&part=snippet',
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': `multipart/related; boundary=${boundary}`,
              },
              body: multipartBody,
            },
          );
          if (capRes.ok) {
            captionTrackUploaded = true;
            captionTrackNote = `Native YouTube CC track (${isoLang}) uploaded + burned-in captions.`;
          } else {
            const capErr = redactSecrets(await capRes.text().catch(() => ''));
            captionTrackNote = `Video uploaded with burned-in captions; CC track upload returned HTTP ${capRes.status} (${capErr.slice(0, 120)}).`;
          }
        } catch (capErr) {
          captionTrackNote = `Video uploaded with burned-in captions; CC track skipped (${redactSecrets(capErr).slice(0, 120)}).`;
        }
      } else if (srtText && !canUploadCaptions) {
        captionTrackNote =
          'Video uploaded with burned-in captions. Reconnect YouTube OAuth to grant youtube.force-ssl for native .srt CC track upload.';
      }
    }

    // Optional custom thumbnail PNG upload (.thumb.png beside .mp4)
    let thumbnailUploaded = false;
    const candidateThumbPath = safeRenderedPath.replace(/\.mp4$/, '.thumb.png');
    if (options.uploadThumbnail !== false && fs.existsSync(candidateThumbPath)) {
      try {
        const thumbRes = await fetchFn(
          `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'image/png',
            },
            body: fs.readFileSync(candidateThumbPath),
          },
        );
        thumbnailUploaded = thumbRes.ok;
      } catch {
        thumbnailUploaded = false;
      }
    }

    const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const doneAt = nowIso();
    db.prepare(
      `UPDATE publishing_jobs SET status = 'published', stage = 'completed', progress = 100, platform_post_id = ?, platform_url = ?, external_post_id = ?, external_post_url = ?, error = NULL, last_error_code = NULL, is_permanent_error = 0, network_blocked_at = NULL, status_reason = 'Published to YouTube', updated_at = ? WHERE id = ?`,
    ).run(videoId, videoUrl, videoId, videoUrl, doneAt, jobId);
    db.prepare('UPDATE content_projects SET status = ?, caption_text = COALESCE(NULLIF(?, \'\'), caption_text), updated_at = ? WHERE id = ?').run(
      'published',
      finalDescription,
      doneAt,
      project.id,
    );
    db.prepare(
      `INSERT INTO published_posts (owner_uid, channel_id, content_id, platform, platform_post_id, platform_url, privacy_status, scheduled_publish_at, published_at)
       VALUES (?, ?, ?, 'youtube', ?, ?, ?, ?, ?)`,
    ).run(ownerUid, channel.id, project.id, videoId, videoUrl, privacy, publishAt, doneAt);

    appendJobEvent(db, jobId, ownerUid, `Published to YouTube (${privacy}): ${videoUrl} · ${captionTrackNote}`, 100);
    addOwnerLog(db, ownerUid, 'publisher', `YouTube video uploaded (${privacy}): ${videoUrl}`, channel.id);
    recordUsageEntry(db, {
      ownerUid,
      provider: 'youtube',
      model: 'youtube_data_v3',
      operation: 'publish_youtube',
      units: 1600,
    });
    recordAuditLog(db, {
      ownerUid,
      action: 'publish.youtube',
      resourceType: 'content_project',
      resourceId: project.id,
      details: { videoId, videoUrl, privacy, thumbnailUploaded },
    });
    createNotification(db, {
      ownerUid,
      severity: 'info',
      category: 'publishing',
      title: `Published to YouTube (${privacy})`,
      message: `${videoTitle} -> ${videoUrl}`,
      channelId: channel.id,
      contentId: project.id,
    });

    return {
      status: 'published',
      uploaded: true,
      video_id: videoId,
      video_url: videoUrl,
      privacy_status: privacy,
      publish_at: publishAt,
      thumbnail_uploaded: thumbnailUploaded,
      caption_track_uploaded: captionTrackUploaded,
      caption_track_note: captionTrackNote,
      subtitles_burned_in: (project.subtitle_style || 'Bold').toLowerCase() !== 'none',
      job_id: jobId,
    };
  } catch (err) {
    // Post-error reconciliation against YouTube to prevent duplicate uploads on timeout retries
    const reconciled = await reconcileRecentYouTubeUpload(
      fetchFn,
      accessToken,
      (options.title || project.title || 'AI Short').trim().slice(0, 100),
    );
    if (reconciled) {
      const doneAt = nowIso();
      db.prepare(
        `UPDATE publishing_jobs SET status = 'published', stage = 'reconciled', progress = 100, platform_post_id = ?, platform_url = ?, updated_at = ? WHERE id = ?`,
      ).run(reconciled.videoId, reconciled.videoUrl, doneAt, jobId);
      db.prepare("UPDATE content_projects SET status = 'published', updated_at = ? WHERE id = ?").run(doneAt, project.id);
      db.prepare(
        `INSERT OR IGNORE INTO published_posts (owner_uid, channel_id, content_id, platform, platform_post_id, platform_url, privacy_status, published_at)
         VALUES (?, ?, ?, 'youtube', ?, ?, ?, ?)`,
      ).run(ownerUid, channel.id, project.id, reconciled.videoId, reconciled.videoUrl, privacy, doneAt);
      appendJobEvent(db, jobId, ownerUid, `Reconciled existing YouTube upload: ${reconciled.videoUrl}`, 100);
      return {
        status: 'published',
        uploaded: true,
        reconciled: true,
        video_id: reconciled.videoId,
        video_url: reconciled.videoUrl,
        privacy_status: privacy,
        job_id: jobId,
      };
    }

    const msg = redactSecrets(err);
    db.prepare('UPDATE publishing_jobs SET status = ?, error = ?, updated_at = ? WHERE id = ?').run(
      'failed',
      msg.slice(0, 800),
      nowIso(),
      jobId,
    );
    appendJobEvent(db, jobId, ownerUid, `Upload error: ${msg}`);
    addOwnerLog(db, ownerUid, 'publisher', `YouTube publish failed: ${msg}`, channel.id, 'ERROR');
    throw Object.assign(new Error(msg), { status: (err as { status?: number })?.status || 502 });
  }
}

export async function publishToInstagramReel(
  db: Database.Database,
  ownerUid: string,
  contentId: number,
  options: InstagramPublishOptions,
  fetchFn: typeof fetch = fetch,
) {
  const userSettings = getOrInitUserSettings(db, ownerUid);
  const project = db
    .prepare('SELECT * FROM content_projects WHERE id = ? AND owner_uid = ?')
    .get(contentId, ownerUid) as
    | {
        id: number;
        channel_id: number;
        title: string;
        script: string;
        description: string;
        caption_text: string;
        subtitle_style: string;
        hashtags_json: string;
        rendered_path: string | null;
        staged_video_url: string | null;
        staged_storage_path: string | null;
        approval_status: string;
        approved_by?: string | null;
        scheduled_publish_at?: string | null;
      }
    | undefined;
  if (!project) throw Object.assign(new Error('Content project not found.'), { status: 404 });

  const channel = db
    .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
    .get(project.channel_id, ownerUid) as { id: number; platform: string } | undefined;
  if (!channel || channel.platform !== 'instagram') {
    throw Object.assign(new Error('This content draft is not assigned to an Instagram channel.'), { status: 422 });
  }

  const account = db
    .prepare('SELECT * FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
    .get(channel.id, ownerUid) as
    | { connected: number; account_type: string; granted_scopes: string }
    | undefined;
  if (!account || !account.connected) {
    throw Object.assign(new Error('Connect an Instagram account (Meta OAuth, Facebook Page, Webhook Bridge, or Server Token) first.'), { status: 409 });
  }
  if (account.account_type && !['BUSINESS', 'MEDIA_CREATOR', 'FACEBOOK_GRAPH_IG', 'WEBHOOK_BRIDGE'].includes(account.account_type)) {
    throw Object.assign(new Error('Instagram Reel publishing requires a Business, Creator, Facebook-linked IG, or Webhook Bridge connection.'), {
      status: 403,
    });
  }

  if (project.approval_status !== 'approved') {
    throw Object.assign(new Error('Content must be approved before publishing.'), { status: 409 });
  }
  let safeRenderedPath: string | null = null;
  if (project.rendered_path) {
    try {
      safeRenderedPath = resolveConfinedStudioFile(EXPORTS_DIR, project.rendered_path, { expectedOwnerUid: ownerUid });
    } catch {
      safeRenderedPath = null;
    }
  }
  const hasLocalRenderedFile = Boolean(safeRenderedPath && fs.existsSync(safeRenderedPath));
  const stagedUrl = String((project as { staged_video_url?: string | null }).staged_video_url || '').trim();
  const hasValidStagedUrl = Boolean(stagedUrl && isValidDefaultBucketUrl(stagedUrl, ownerUid));
  if (!hasLocalRenderedFile && !hasValidStagedUrl) {
    throw Object.assign(new Error('Render a vertical MP4 video before publishing.'), { status: 409 });
  }

  const existingPost = db
    .prepare('SELECT * FROM published_posts WHERE owner_uid = ? AND channel_id = ? AND content_id = ? AND platform = ?')
    .get(ownerUid, channel.id, project.id, 'instagram') as
    | { platform_post_id: string; platform_url: string }
    | undefined;
  if (existingPost) {
    throw Object.assign(new Error(`Already published to Instagram (${existingPost.platform_post_id}).`), { status: 409 });
  }

  if ((userSettings as { emergency_stop?: number }).emergency_stop === 1) {
    throw Object.assign(new Error('Emergency Stop is active. Resume operations before publishing.'), { status: 423 });
  }

  if (userSettings.simulation_mode === 1) {
    addOwnerLog(
      db,
      ownerUid,
      'publisher',
      `Simulation mode active: Instagram Reel publish for content #${project.id} was blocked.`,
      channel.id,
    );
    return {
      status: 'simulation',
      uploaded: false,
      message: 'Simulation mode is enabled. No Reel container was created on Meta.',
    };
  }

  const storageStatus = getMediaStorageStatus();
  if (!storageStatus.ready) {
    const missing = storageStatus.items.filter((i) => !i.configured).map((i) => i.key);
    throw Object.assign(
      new Error(`Instagram Reel publishing requires media storage (${missing.join(', ')}).`),
      { status: 503 },
    );
  }

  const usingDefaultBucket = storageStatus.provider === 'firebase_default' || storageStatus.provider === 'gemini_files';
  if (usingDefaultBucket) {
    if (!project.staged_video_url || !isValidDefaultBucketUrl(project.staged_video_url, ownerUid)) {
      throw Object.assign(
        new Error(
          `Stage this rendered MP4 to your Firebase Default Bucket (${storageStatus.defaultBucket}) first so Meta receives a valid HTTPS video_url.`,
        ),
        { status: 409 },
      );
    }
  }

  const hasIgPublishScope =
    account.granted_scopes.includes('instagram_business_content_publish') ||
    account.granted_scopes.includes('instagram_business_content_publishing') ||
    account.granted_scopes.includes('instagram_content_publish') ||
    (account.account_type === 'WEBHOOK_BRIDGE' && account.granted_scopes.includes('webhook_publish'));
  if (!hasIgPublishScope) {
    throw Object.assign(
      new Error('Missing approved Instagram publish permission (instagram_business_content_publish / instagram_content_publish / webhook_publish). Reconnect account.'),
      { status: 403 },
    );
  }

  if (!options.confirmLive) {
    throw Object.assign(
      new Error('Explicit user confirmation (confirm_live=true) is required before publishing an Instagram Reel.'),
      { status: 400 },
    );
  }

  // Non-bypassable Stage 3D Review Mode gate: automated actors and missing/stale human ledger approvals are blocked.
  const igApprovedBy = String(project.approved_by || '').trim().toLowerCase();
  if (igApprovedBy && ['agent', 'worker:', 'system:', 'cron:'].some((p) => igApprovedBy.startsWith(p))) {
    throw new PublishApprovalError(
      'NON_HUMAN_APPROVAL_BLOCKED',
      'Automated agent or worker approval cannot authorize a live Instagram Reel publish in Review Mode.',
    );
  }
  const igContentSha = computePublishContentHash({
    contentId: project.id,
    channelId: channel.id,
    platform: 'instagram',
    title: project.title,
    caption: project.caption_text || '',
    script: project.script || '',
    renderedPath: project.rendered_path || '',
  });
  assertHumanPublishApproval(db, {
    ownerUid,
    channelId: channel.id,
    contentId: project.id,
    platform: 'instagram',
    contentSha256: igContentSha,
  });

  if (!options.bypassQualityGate) {
    const qg = await runContentQualityGate(db, ownerUid, project.id, { persist: true, notifyOnFail: true });
    if (!qg.passed) {
      const firstIssue = qg.issues.find((i) => i.severity === 'error')?.message || 'Failed quality check';
      throw Object.assign(new Error(`Quality Gate blocked Instagram publish: ${firstIssue}`), { status: 422 });
    }
  }

  const { accessToken, accountId: igUserId, accountType, graphHost, webhookUrl } = await ensureValidAccessToken(db, ownerUid, channel.id);
  const now = nowIso();
  const idempotencyKey = createDeterministicIdempotencyKey({
    ownerUid,
    channelId: channel.id,
    contentId: project.id,
    platform: 'instagram',
    jobType: 'publish_instagram',
    scheduledSlot: project.scheduled_publish_at || 'manual',
  });

  const igClaimTx = db.transaction((): { jobId: number; containerId: string | null } => {
    const existingPost = db
      .prepare('SELECT platform_post_id FROM published_posts WHERE owner_uid = ? AND channel_id = ? AND content_id = ? AND platform = ?')
      .get(ownerUid, channel.id, project.id, 'instagram') as { platform_post_id: string } | undefined;
    if (existingPost?.platform_post_id) {
      throw Object.assign(new Error(`Duplicate Reel publish blocked (${existingPost.platform_post_id}).`), { status: 409 });
    }

    const existingJob = db
      .prepare('SELECT id, status, platform_container_id, platform_post_id FROM publishing_jobs WHERE idempotency_key = ?')
      .get(idempotencyKey) as
      | { id: number; status: string; platform_container_id: string | null; platform_post_id: string | null }
      | undefined;

    if (existingJob?.status === 'published' && existingJob.platform_post_id) {
      throw Object.assign(new Error(`Duplicate Reel publish blocked (${existingJob.platform_post_id}).`), { status: 409 });
    }
    if (existingJob?.status === 'running' || existingJob?.status === 'uploading') {
      throw Object.assign(new Error('Reel publish already in progress by another worker; duplicate publish blocked.'), {
        status: 409,
      });
    }
    if (existingJob) {
      const claim = db
        .prepare(
          `UPDATE publishing_jobs
           SET status = 'uploading', stage = 'instagram_media_stage', error = NULL, attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND status NOT IN ('running', 'uploading', 'published')`,
        )
        .run(now, existingJob.id);
      if (claim.changes === 0) {
        throw Object.assign(new Error('Reel publish already claimed by another worker.'), { status: 409 });
      }
      return { jobId: existingJob.id, containerId: existingJob.platform_container_id || null };
    }

    const ins = db
      .prepare(
        `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, attempts, idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, 'publish_instagram', 'uploading', 'instagram_media_stage', 10, 1, ?, ?, ?)`,
      )
      .run(ownerUid, channel.id, project.id, idempotencyKey, now, now);
    if (ins.changes === 0) {
      throw Object.assign(new Error('Reel publish already claimed by another worker.'), { status: 409 });
    }
    return { jobId: Number(ins.lastInsertRowid), containerId: null };
  });

  const claimedIg = igClaimTx();
  const jobId = claimedIg.jobId;
  let containerId = claimedIg.containerId;

  let cleanupStorage: (() => Promise<void>) | null = null;
  try {
    const hashtags = (JSON.parse(project.hashtags_json || '[]') as string[]).slice(0, 20).join(' ');
    const baseCaption = (
      options.caption ||
      project.caption_text ||
      `${project.title}\n\n${project.description}\n\n${hashtags}`
    ).trim();
    const transcriptAddon =
      options.includeSubtitlesInCaption && project.script && !options.caption
        ? `\n\n[Captions]\n${project.script.trim()}`
        : '';
    const caption = `${baseCaption}${transcriptAddon}`.trim().slice(0, 2200);

    if (!containerId) {
      let videoUrl = '';
      if (usingDefaultBucket && hasValidStagedUrl) {
        appendJobEvent(db, jobId, ownerUid, `Using default bucket HTTPS URL (${storageStatus.defaultBucket})...`, 25);
        videoUrl = stagedUrl;
      } else {
        if ((!safeRenderedPath || !fs.existsSync(safeRenderedPath)) && hasValidStagedUrl) {
          const dlRes = await fetchFn(stagedUrl);
          if (dlRes.ok) {
            const dest = getOwnerExportPath(ownerUid, channel.id, project.id);
            fs.writeFileSync(dest, Buffer.from(await dlRes.arrayBuffer()));
            db.prepare('UPDATE content_projects SET rendered_path = ?, updated_at = ? WHERE id = ?').run(dest, nowIso(), project.id);
            safeRenderedPath = dest;
          }
        }
        if (!safeRenderedPath || !fs.existsSync(safeRenderedPath)) {
          throw Object.assign(new Error('Rendered MP4 file does not exist on disk.'), { status: 409 });
        }
        appendJobEvent(db, jobId, ownerUid, 'Uploading rendered MP4 to short-lived HTTPS object storage...', 20);
        const signed = await uploadAndSignVideoForMeta({
          filePath: safeRenderedPath,
          ownerUid,
          channelId: channel.id,
          contentId: project.id,
        });
        cleanupStorage = signed.cleanup;
        videoUrl = signed.signedUrl;
      }

      if (accountType === 'WEBHOOK_BRIDGE' && webhookUrl) {
        appendJobEvent(db, jobId, ownerUid, 'Dispatching Reel payload to configured Instagram Webhook Bridge...', 60);
        const hashtagsArr = (JSON.parse(project.hashtags_json || '[]') as string[]).slice(0, 20);
        const whRes = await safeFetchExternalUrl(
          webhookUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify({
              event: 'instagram.reel.publish',
              channel_id: channel.id,
              content_id: project.id,
              title: project.title,
              caption,
              hashtags: hashtagsArr,
              video_url: videoUrl,
              share_to_feed: options.shareToFeed ?? true,
              aspect_ratio: '9:16',
              idempotency_key: idempotencyKey,
              timestamp: nowIso(),
            }),
          },
          { fetchFn, requireHttps: true, maxRedirects: 0, label: 'Instagram webhook URL' },
        );
        if (!whRes.ok) {
          const errText = redactSecrets(await whRes.text().catch(() => ''));
          throw new Error(`Webhook bridge returned HTTP ${whRes.status}: ${errText.slice(0, 200)}`);
        }
        const whJson = (await whRes.json().catch(() => ({}))) as {
          id?: string;
          media_id?: string;
          post_id?: string;
          permalink?: string;
          url?: string;
        };
        const bridgeId = String(whJson.media_id || whJson.post_id || whJson.id || `webhook_${jobId}_${project.id}`);
        const bridgeUrl = String(whJson.permalink || whJson.url || '');
        const doneAt = nowIso();
        db.prepare(
          `UPDATE publishing_jobs SET status = 'published', stage = 'completed', progress = 100, platform_post_id = ?, platform_url = ?, updated_at = ? WHERE id = ?`,
        ).run(bridgeId, bridgeUrl, doneAt, jobId);
        db.prepare(
          "UPDATE content_projects SET status = ?, caption_text = COALESCE(NULLIF(?, ''), caption_text), updated_at = ? WHERE id = ?",
        ).run('published', caption, doneAt, project.id);
        db.prepare(
          `INSERT INTO published_posts (owner_uid, channel_id, content_id, platform, platform_post_id, platform_url, privacy_status, published_at)
           VALUES (?, ?, ?, 'instagram', ?, ?, 'public', ?)`,
        ).run(ownerUid, channel.id, project.id, bridgeId, bridgeUrl, doneAt);

        appendJobEvent(db, jobId, ownerUid, `Published Instagram Reel via Webhook Bridge (${bridgeId})`, 100);
        addOwnerLog(db, ownerUid, 'publisher', `Instagram Reel dispatched via Webhook Bridge: ${bridgeId}`, channel.id);
        recordUsageEntry(db, {
          ownerUid,
          provider: 'instagram',
          model: 'webhook_bridge',
          operation: 'publish_instagram',
          units: 1,
        });
        recordAuditLog(db, {
          ownerUid,
          action: 'publish.instagram_webhook',
          resourceType: 'content_project',
          resourceId: project.id,
          details: { mediaId: bridgeId, permalink: bridgeUrl },
        });
        createNotification(db, {
          ownerUid,
          severity: 'info',
          category: 'publishing',
          title: 'Dispatched Instagram Reel via Webhook',
          message: `${project.title} -> ${bridgeUrl || bridgeId}`,
          channelId: channel.id,
          contentId: project.id,
        });
        return {
          status: 'published',
          uploaded: true,
          via: 'webhook_bridge',
          media_id: bridgeId,
          permalink: bridgeUrl,
          subtitles_burned_in: (project.subtitle_style || 'Bold').toLowerCase() !== 'none',
          job_id: jobId,
        };
      }

      appendJobEvent(db, jobId, ownerUid, `Creating Meta Instagram Reel container (${graphHost})...`, 40);
      const createRes = await fetchFn(
        `https://${graphHost}/${config.metaApiVersion}/${encodeURIComponent(igUserId)}/media`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            media_type: 'REELS',
            video_url: videoUrl,
            caption,
            share_to_feed: String(options.shareToFeed ?? true),
            access_token: accessToken,
          }),
        },
      );
      const createJson = (await createRes.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
      if (!createRes.ok || !createJson.id) {
        throw new Error(createJson.error?.message || `Meta container creation failed (${createRes.status})`);
      }
      containerId = createJson.id;
      db.prepare('UPDATE publishing_jobs SET platform_container_id = ?, stage = ?, updated_at = ? WHERE id = ?').run(
        containerId,
        'instagram_container_processing',
        nowIso(),
        jobId,
      );
    }

    appendJobEvent(db, jobId, ownerUid, `Polling container ${containerId} processing status...`, 60);
    let containerStatus = 'IN_PROGRESS';
    for (let poll = 0; poll < 15; poll++) {
      const statusRes = await fetchFn(
        `https://${graphHost}/${config.metaApiVersion}/${encodeURIComponent(
          containerId,
        )}?fields=status_code,status&access_token=${encodeURIComponent(accessToken)}`,
      );
      const statusJson = (await statusRes.json().catch(() => ({}))) as {
        status_code?: string;
        status?: string;
        error?: { message?: string };
      };
      if (!statusRes.ok) {
        throw new Error(statusJson.error?.message || `Container status poll failed (${statusRes.status})`);
      }
      containerStatus = String(statusJson.status_code || statusJson.status || '').toUpperCase();
      if (containerStatus === 'FINISHED') break;
      if (containerStatus === 'ERROR' || containerStatus === 'EXPIRED') {
        throw new Error(`Instagram media container ${containerStatus}: ${statusJson.status || 'processing failed'}`);
      }
      await new Promise((r) => setTimeout(r, 2000));
    }

    if (containerStatus !== 'FINISHED') {
      throw new Error(`Instagram container ${containerId} did not finish processing in time (last status: ${containerStatus}). Retry later without creating a new container.`);
    }

    appendJobEvent(db, jobId, ownerUid, 'Publishing Instagram Reel container...', 85);
    const pubRes = await fetchFn(
      `https://${graphHost}/${config.metaApiVersion}/${encodeURIComponent(igUserId)}/media_publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          creation_id: containerId,
          access_token: accessToken,
        }),
      },
    );
    const pubJson = (await pubRes.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
    if (!pubRes.ok || !pubJson.id) {
      throw new Error(pubJson.error?.message || `Instagram media_publish failed (${pubRes.status})`);
    }

    let permalink = '';
    try {
      const linkRes = await fetchFn(
        `https://${graphHost}/${config.metaApiVersion}/${encodeURIComponent(pubJson.id)}?fields=permalink&access_token=${encodeURIComponent(
          accessToken,
        )}`,
      );
      if (linkRes.ok) {
        const linkJson = (await linkRes.json()) as { permalink?: string };
        permalink = linkJson.permalink || '';
      }
    } catch {
      // optional permalink
    }

    const doneAt = nowIso();
    db.prepare(
      `UPDATE publishing_jobs SET status = 'published', stage = 'completed', progress = 100, platform_post_id = ?, platform_url = ?, external_post_id = ?, external_post_url = ?, error = NULL, last_error_code = NULL, is_permanent_error = 0, network_blocked_at = NULL, status_reason = 'Published to Instagram Reels', updated_at = ? WHERE id = ?`,
    ).run(pubJson.id, permalink, pubJson.id, permalink, doneAt, jobId);
    db.prepare(
      'UPDATE content_projects SET status = ?, caption_text = COALESCE(NULLIF(?, \'\'), caption_text), updated_at = ? WHERE id = ?',
    ).run('published', caption, doneAt, project.id);
    db.prepare(
      `INSERT INTO published_posts (owner_uid, channel_id, content_id, platform, platform_post_id, platform_url, privacy_status, published_at)
       VALUES (?, ?, ?, 'instagram', ?, ?, 'public', ?)`,
    ).run(ownerUid, channel.id, project.id, pubJson.id, permalink, doneAt);

    appendJobEvent(db, jobId, ownerUid, `Published Instagram Reel (${pubJson.id})`, 100);
    addOwnerLog(db, ownerUid, 'publisher', `Instagram Reel published: ${pubJson.id}`, channel.id);
    recordUsageEntry(db, {
      ownerUid,
      provider: 'instagram',
      model: 'meta_graph_reels',
      operation: 'publish_instagram',
      units: 1,
    });
    recordAuditLog(db, {
      ownerUid,
      action: 'publish.instagram',
      resourceType: 'content_project',
      resourceId: project.id,
      details: { mediaId: pubJson.id, permalink, containerId },
    });
    createNotification(db, {
      ownerUid,
      severity: 'info',
      category: 'publishing',
      title: 'Published Instagram Reel',
      message: `${project.title} -> ${permalink || pubJson.id}`,
      channelId: channel.id,
      contentId: project.id,
    });

    if (cleanupStorage && pubJson.id && containerId && channel.id) {
      await cleanupStorage().catch(() => {});
    }

    return {
      status: 'published',
      uploaded: true,
      media_id: pubJson.id,
      container_id: containerId,
      permalink,
      subtitles_burned_in: (project.subtitle_style || 'Bold').toLowerCase() !== 'none',
      job_id: jobId,
    };
  } catch (err) {
    const captionPrefix = (options.caption || project.caption_text || project.title || '').trim();
    const reconciled =
      accountType === 'WEBHOOK_BRIDGE'
        ? null
        : await reconcileRecentInstagramPost(fetchFn, igUserId, accessToken, captionPrefix, graphHost);
    if (reconciled) {
      const doneAt = nowIso();
      db.prepare(
        `UPDATE publishing_jobs SET status = 'published', stage = 'reconciled', progress = 100, platform_post_id = ?, platform_url = ?, updated_at = ? WHERE id = ?`,
      ).run(reconciled.mediaId, reconciled.permalink, doneAt, jobId);
      db.prepare("UPDATE content_projects SET status = 'published', updated_at = ? WHERE id = ?").run(doneAt, project.id);
      db.prepare(
        `INSERT OR IGNORE INTO published_posts (owner_uid, channel_id, content_id, platform, platform_post_id, platform_url, privacy_status, published_at)
         VALUES (?, ?, ?, 'instagram', ?, ?, 'public', ?)`,
      ).run(ownerUid, channel.id, project.id, reconciled.mediaId, reconciled.permalink, doneAt);
      appendJobEvent(db, jobId, ownerUid, `Reconciled existing Instagram Reel: ${reconciled.mediaId}`, 100);
      if (cleanupStorage && reconciled.mediaId && containerId && channel.id) {
        await cleanupStorage().catch(() => {});
      }
      return {
        status: 'published',
        uploaded: true,
        reconciled: true,
        media_id: reconciled.mediaId,
        permalink: reconciled.permalink,
        job_id: jobId,
      };
    }

    const msg = redactSecrets(err);
    db.prepare('UPDATE publishing_jobs SET status = ?, error = ?, updated_at = ? WHERE id = ?').run(
      'failed',
      msg.slice(0, 800),
      nowIso(),
      jobId,
    );
    appendJobEvent(db, jobId, ownerUid, `Instagram publish error: ${msg}`);
    addOwnerLog(db, ownerUid, 'publisher', `Instagram Reel publish failed: ${msg}`, channel.id, 'ERROR');
    // Staged media is intentionally RETAINED on failure/timeout/ambiguous state for retry & reconciliation.
    throw Object.assign(new Error(msg), { status: (err as { status?: number })?.status || 502 });
  }
}

export interface DeterministicJobKeyInput {
  ownerUid: string;
  channelId: number;
  contentId?: number | null;
  platform?: string | null;
  jobType: string;
  scheduledSlot?: string | null;
  reprocessAttempt?: number | string | null;
}

export function createDeterministicIdempotencyKey(
  input: string | DeterministicJobKeyInput,
  reprocessAttempt?: number | string | null,
): string {
  if (typeof input === 'string') {
    const normalized = input
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9:._-]+/g, '-')
      .slice(0, 120);
    const attemptTag =
      reprocessAttempt != null && String(reprocessAttempt).trim() !== ''
        ? `:r${String(reprocessAttempt).trim().replace(/[^a-zA-Z0-9_-]/g, '')}`
        : '';
    const canonical = `job:${normalized}${attemptTag}`;
    const digest = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
    return `idk_${normalized.slice(0, 40)}_${digest}`;
  }

  const slot = String(input.scheduledSlot || 'immediate').trim().slice(0, 19);
  const attempt =
    input.reprocessAttempt != null && String(input.reprocessAttempt).trim() !== ''
      ? `reprocess:${String(input.reprocessAttempt).trim()}`
      : 'primary';
  const canonical = [
    String(input.ownerUid || '').trim(),
    String(Number(input.channelId || 0)),
    String(Number(input.contentId || 0)),
    String(input.platform || 'any').trim().toLowerCase(),
    String(input.jobType || 'job').trim().toLowerCase(),
    slot,
    attempt,
  ].join('|');
  const digest = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  const safeType = String(input.jobType || 'job').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return `idk_${safeType}_${Number(input.channelId || 0)}_${Number(input.contentId || 0)}_${digest}`;
}
