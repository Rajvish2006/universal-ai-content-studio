import type Database from 'better-sqlite3';
import { assertSafeExternalHttpUrl } from '../security.ts';
import { nowIso } from '../db.ts';

export const STARTER_FEEDS: Record<string, Array<{ url: string; publisher: string }>> = {
  technology: [
    { url: 'https://techcrunch.com/feed/', publisher: 'TechCrunch' },
    { url: 'https://www.theverge.com/rss/index.xml', publisher: 'The Verge' },
  ],
  'artificial intelligence': [
    { url: 'https://techcrunch.com/category/artificial-intelligence/feed/', publisher: 'TechCrunch AI' },
    { url: 'https://news.google.com/rss/search?q=artificial+intelligence+AI&hl=en-US&gl=US&ceid=US:en', publisher: 'Google News' },
  ],
  gaming: [
    { url: 'https://www.pcgamer.com/rss/', publisher: 'PC Gamer' },
    { url: 'https://news.google.com/rss/search?q=video+games+gaming&hl=en-US&gl=US&ceid=US:en', publisher: 'Google News' },
  ],
  science: [
    { url: 'https://www.sciencedaily.com/rss/top/science.xml', publisher: 'ScienceDaily' },
  ],
  business: [
    { url: 'https://feeds.feedburner.com/entrepreneur/latest', publisher: 'Entrepreneur' },
    { url: 'https://news.google.com/rss/search?q=business+startups&hl=en-US&gl=US&ceid=US:en', publisher: 'Google News' },
  ],
  finance: [
    { url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories', publisher: 'MarketWatch' },
  ],
  'news and current affairs': [
    { url: 'https://feeds.bbci.co.uk/news/world/rss.xml', publisher: 'BBC News' },
  ],
};

export function buildGoogleNewsRssUrl(query: string): string {
  const clean = query.trim().slice(0, 120) || 'technology';
  return `https://news.google.com/rss/search?q=${encodeURIComponent(clean)}&hl=en-US&gl=US&ceid=US:en`;
}

function stripHtmlAndCdata(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(block: string, tag: string): string {
  const regex = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = block.match(regex);
  return m ? m[1].trim() : '';
}

function extractAtomLink(block: string): string {
  const attrMatch = block.match(/<link[^>]+href=["']([^"']+)["'][^>]*\/?>/i);
  if (attrMatch) return attrMatch[1].trim();
  return stripHtmlAndCdata(extractTag(block, 'link'));
}

export interface DiscoveredTrendItem {
  topic: string;
  source_title: string;
  source_url: string;
  publisher: string;
  published_at: string | null;
  fetched_at: string;
  verified: boolean;
  verification_note: string;
  summary: string;
  relevance: number;
  trend_score: number;
  reliability: number;
}

export function parseFeedXml(
  xml: string,
  defaultPublisher: string,
  fetchedAt: string,
  limit = 15,
): DiscoveredTrendItem[] {
  const rows: DiscoveredTrendItem[] = [];
  const rssItems = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
  const atomEntries = rssItems.length === 0 ? [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)] : [];

  const blocks = rssItems.length > 0 ? rssItems : atomEntries;
  const isAtom = rssItems.length === 0;

  for (const match of blocks) {
    const block = match[1];
    const title = stripHtmlAndCdata(extractTag(block, 'title'));
    const rawLink = isAtom ? extractAtomLink(block) : stripHtmlAndCdata(extractTag(block, 'link'));
    const sourcePublisher = stripHtmlAndCdata(extractTag(block, 'source'));
    const publisher = sourcePublisher || defaultPublisher;
    const pubDateRaw = stripHtmlAndCdata(
      extractTag(block, isAtom ? 'published' : 'pubDate') || extractTag(block, 'updated'),
    );
    const summaryRaw = stripHtmlAndCdata(
      extractTag(block, isAtom ? 'summary' : 'description') || extractTag(block, 'content'),
    );

    if (!title || !rawLink) continue;

    let validUrl = false;
    try {
      assertSafeExternalHttpUrl(rawLink);
      validUrl = true;
    } catch {
      validUrl = false;
    }
    if (!validUrl) continue;

    let parsedIso: string | null = null;
    if (pubDateRaw) {
      const d = new Date(pubDateRaw);
      if (!Number.isNaN(d.getTime())) parsedIso = d.toISOString();
    }

    const verified = Boolean(validUrl && parsedIso && publisher);
    const verificationNote = verified
      ? `Fetched directly from ${publisher} RSS/Atom feed.`
      : 'Partial metadata: publication date or publisher could not be confirmed.';

    rows.push({
      topic: title.slice(0, 300),
      source_title: title.slice(0, 300),
      source_url: rawLink,
      publisher,
      published_at: parsedIso,
      fetched_at: fetchedAt,
      verified,
      verification_note: verificationNote,
      summary: summaryRaw.slice(0, 600),
      relevance: verified ? 0.75 : 0.45,
      trend_score: verified ? 0.7 : 0.4,
      reliability: verified ? 0.85 : 0.45,
    });

    if (rows.length >= limit) break;
  }

  return rows;
}

export async function discoverNicheTrends(
  db: Database.Database,
  ownerUid: string,
  nicheId: number,
  channelId: number | null = null,
  customFeedUrl?: string,
  topicQuery?: string,
) {
  const niche = db
    .prepare('SELECT * FROM niches WHERE id = ? AND (owner_uid IS NULL OR owner_uid = ?)')
    .get(nicheId, ownerUid) as { id: number; name: string } | undefined;

  if (!niche) {
    throw Object.assign(new Error('Niche not found'), { status: 404 });
  }

  let feedList: Array<{ url: string; publisher: string }> = [];
  if (customFeedUrl && customFeedUrl.trim()) {
    const parsed = assertSafeExternalHttpUrl(customFeedUrl.trim());
    feedList = [{ url: parsed.toString(), publisher: parsed.hostname }];
  } else {
    const lower = niche.name.toLowerCase();
    const matched = Object.entries(STARTER_FEEDS).find(([key]) => lower.includes(key));
    feedList = matched ? [...matched[1]] : [];
    const searchQuery = [topicQuery?.trim(), niche.name].filter(Boolean).join(' ');
    const gnewsUrl = buildGoogleNewsRssUrl(searchQuery);
    if (!feedList.some((f) => f.url === gnewsUrl)) {
      feedList.push({ url: gnewsUrl, publisher: 'Google News RSS' });
    }
  }

  const fetchedAt = nowIso();
  const discoveredItems: DiscoveredTrendItem[] = [];
  const errors: string[] = [];

  for (const feed of feedList) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const res = await fetch(feed.url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'UniversalAIContentStudio/1.0' },
      });
      if (!res.ok) {
        errors.push(`${feed.publisher} returned HTTP ${res.status}`);
        continue;
      }
      const xml = await res.text();
      discoveredItems.push(...parseFeedXml(xml, feed.publisher, fetchedAt, 15));
    } catch (err) {
      errors.push(`${feed.publisher}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  let discovered = 0;
  let duplicatesSkipped = 0;

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO trends (
      owner_uid, niche_id, channel_id, topic, source_title, source_url, publisher,
      published_at, fetched_at, verified, verification_note, review_status,
      keywords_json, relevance, trend_score, reliability, summary
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '[]', ?, ?, ?, ?)
  `);

  const tx = db.transaction(() => {
    for (const item of discoveredItems) {
      const info = insertStmt.run(
        ownerUid,
        nicheId,
        channelId,
        item.topic,
        item.source_title,
        item.source_url,
        item.publisher,
        item.published_at,
        item.fetched_at,
        item.verified ? 1 : 0,
        item.verification_note,
        item.relevance,
        item.trend_score,
        item.reliability,
        item.summary,
      );
      if (info.changes > 0) discovered++;
      else duplicatesSkipped++;
    }
  });
  tx();

  return {
    discovered,
    duplicates_skipped: duplicatesSkipped,
    source_count: feedList.length,
    niche: niche.name,
    fetched_at: fetchedAt,
    errors,
  };
}
