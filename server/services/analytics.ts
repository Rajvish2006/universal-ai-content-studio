import type Database from 'better-sqlite3';
import { config, redactSecrets } from '../config.ts';
import { nowIso } from '../db.ts';
import { asDbClient, type DbClient } from '../db/client.ts';
import { ensureValidAccessToken } from './oauth.ts';

export async function fetchChannelAnalytics(
  db: Database.Database | DbClient,
  ownerUid: string,
  channelId: number,
  days = 28,
  fetchFn: typeof fetch = fetch,
) {
  const client = asDbClient(db);
  const channel = await client.get<{ id: number; name: string; platform: 'youtube' | 'instagram' }>(
    'SELECT id, name, platform FROM channels WHERE id = ? AND owner_uid = ?',
    [channelId, ownerUid],
  );

  if (!channel) {
    throw Object.assign(new Error('Channel not found.'), { status: 404 });
  }

  const rangeDays = Math.min(90, Math.max(7, Number(days) || 28));
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = new Date(Date.now() - rangeDays * 86400 * 1000).toISOString().slice(0, 10);
  const timeRange = `${startDate} to ${endDate}`;
  const fetchedAt = nowIso();

  let accessToken: string;
  let accountId: string;
  let grantedScopes: string;
  let accountType: string;
  let graphHost: 'graph.instagram.com' | 'graph.facebook.com' = 'graph.instagram.com';

  try {
    if ('dialect' in db) {
      throw Object.assign(new Error('OAuth token lookup requires SQLite adapter until oauth.ts async migration completes.'), { status: 501 });
    }
    const authInfo = await ensureValidAccessToken(db, ownerUid, channelId);
    accessToken = authInfo.accessToken;
    accountId = authInfo.accountId;
    grantedScopes = authInfo.grantedScopes;
    accountType = authInfo.accountType;
    graphHost = authInfo.graphHost;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Account not connected';
    return {
      channel_id: channelId,
      platform: channel.platform,
      available: false,
      metric_source: `${channel.platform === 'youtube' ? 'YouTube Data & Analytics API' : 'Meta Instagram Graph API'}`,
      time_range: timeRange,
      fetched_at: fetchedAt,
      metrics: null,
      unavailable_reason: msg,
    };
  }

  if (channel.platform === 'instagram' && accountType === 'WEBHOOK_BRIDGE') {
    return {
      channel_id: channelId,
      platform: 'instagram',
      available: false,
      metric_source: 'Instagram Webhook Bridge',
      time_range: timeRange,
      fetched_at: fetchedAt,
      metrics: null,
      unavailable_reason:
        'Channel is connected via Webhook Bridge (Make/Zapier/n8n). Automated Reel publishing is active; live Instagram Insights require Meta OAuth or a Server Graph Token.',
    };
  }

  if (channel.platform === 'youtube') {
    try {
      const chRes = await fetchFn(
        'https://www.googleapis.com/youtube/v3/channels?part=statistics,snippet&mine=true',
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (!chRes.ok) {
        throw new Error(`YouTube channels API returned HTTP ${chRes.status}`);
      }
      const chJson = (await chRes.json()) as {
        items?: Array<{
          statistics?: { viewCount?: string; subscriberCount?: string; videoCount?: string; hiddenSubscriberCount?: boolean };
        }>;
      };
      const stats = chJson.items?.[0]?.statistics;
      const metrics: Record<string, unknown> = {
        total_channel_views: stats?.viewCount ? Number(stats.viewCount) : null,
        subscribers: stats?.hiddenSubscriberCount ? 'Hidden by channel' : stats?.subscriberCount ? Number(stats.subscriberCount) : null,
        video_count: stats?.videoCount ? Number(stats.videoCount) : null,
      };

      let analyticsNote: string | null = null;
      if (grantedScopes.includes('yt-analytics.readonly')) {
        const ytAnUrl = `https://youtubeanalytics.googleapis.com/v2/reports?ids=channel%3D%3DMINE&startDate=${startDate}&endDate=${endDate}&metrics=views,estimatedMinutesWatched,likes,subscribersGained`;
        const anRes = await fetchFn(ytAnUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
        if (anRes.ok) {
          const anJson = (await anRes.json()) as { rows?: Array<number[]> };
          const row = anJson.rows?.[0];
          if (row) {
            metrics.period_views = row[0];
            metrics.period_minutes_watched = row[1];
            metrics.period_likes = row[2];
            metrics.period_subscribers_gained = row[3];
          }
        } else {
          analyticsNote = `YouTube Analytics time-series unavailable (HTTP ${anRes.status}); showing YouTube Data API v3 channel totals.`;
        }
      } else {
        analyticsNote =
          'YouTube Analytics period metrics require the yt-analytics.readonly scope. Reconnect OAuth to grant it; showing channel totals only.';
      }

      await client.run(
        `INSERT INTO analytics_snapshots (owner_uid, channel_id, platform, metric_source, time_range, metrics_json, error, fetched_at)
         VALUES (?, ?, 'youtube', 'YouTube Data API v3 / Analytics API v2', ?, ?, ?, ?)`,
        [ownerUid, channelId, timeRange, JSON.stringify(metrics), analyticsNote, fetchedAt],
      );

      return {
        channel_id: channelId,
        platform: 'youtube',
        available: true,
        metric_source: 'YouTube Data API v3 / Analytics API v2',
        time_range: timeRange,
        fetched_at: fetchedAt,
        metrics,
        unavailable_reason: analyticsNote,
      };
    } catch (err) {
      const msg = redactSecrets(err);
      return {
        channel_id: channelId,
        platform: 'youtube',
        available: false,
        metric_source: 'YouTube Data API v3 / Analytics API v2',
        time_range: timeRange,
        fetched_at: fetchedAt,
        metrics: null,
        unavailable_reason: msg,
      };
    }
  }

  // Instagram Graph API insights
  try {
    const profileRes = await fetchFn(
      `https://${graphHost}/${config.metaApiVersion}/${encodeURIComponent(
        accountId,
      )}?fields=followers_count,follows_count,media_count,username&access_token=${encodeURIComponent(accessToken)}`,
    );
    if (!profileRes.ok) {
      throw new Error(`Instagram profile API returned HTTP ${profileRes.status}`);
    }
    const profile = (await profileRes.json()) as {
      followers_count?: number;
      follows_count?: number;
      media_count?: number;
      username?: string;
    };

    const metrics: Record<string, unknown> = {
      followers_count: profile.followers_count ?? null,
      media_count: profile.media_count ?? null,
    };

    let insightsNote: string | null = null;
    if (
      grantedScopes.includes('instagram_business_manage_insights') ||
      grantedScopes.includes('instagram_manage_insights')
    ) {
      const insightsRes = await fetchFn(
        `https://${graphHost}/${config.metaApiVersion}/${encodeURIComponent(
          accountId,
        )}/insights?metric=reach,profile_views&period=day&metric_type=total_value&access_token=${encodeURIComponent(
          accessToken,
        )}`,
      );
      if (insightsRes.ok) {
        const insightsJson = (await insightsRes.json()) as {
          data?: Array<{ name: string; total_value?: { value?: number } }>;
        };
        for (const item of insightsJson.data || []) {
          if (item.total_value?.value !== undefined) {
            metrics[item.name] = item.total_value.value;
          }
        }
      } else {
        insightsNote = `Instagram Insights endpoint returned HTTP ${insightsRes.status}; verify insights permission and Meta App status.`;
      }
    } else {
      insightsNote =
        'Account insights require approved instagram_business_manage_insights / instagram_manage_insights permission. Showing basic professional profile counts only.';
    }

    await client.run(
      `INSERT INTO analytics_snapshots (owner_uid, channel_id, platform, metric_source, time_range, metrics_json, error, fetched_at)
       VALUES (?, ?, 'instagram', 'Meta Instagram Graph API', ?, ?, ?, ?)`,
      [ownerUid, channelId, timeRange, JSON.stringify(metrics), insightsNote, fetchedAt],
    );

    return {
      channel_id: channelId,
      platform: 'instagram',
      available: true,
      metric_source: 'Meta Instagram Graph API',
      time_range: timeRange,
      fetched_at: fetchedAt,
      metrics,
      unavailable_reason: insightsNote,
    };
  } catch (err) {
    const msg = redactSecrets(err);
    return {
      channel_id: channelId,
      platform: 'instagram',
      available: false,
      metric_source: 'Meta Instagram Graph API',
      time_range: timeRange,
      fetched_at: fetchedAt,
      metrics: null,
      unavailable_reason: msg,
    };
  }
}
