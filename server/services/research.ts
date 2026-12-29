import type Database from 'better-sqlite3';
import { assertSafeExternalHttpUrl, safeFetchExternalUrl } from '../security.ts';
import { nowIso } from '../db.ts';
import { asDbClient, type DbClient } from '../db/client.ts';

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
  db: Database.Database | DbClient,
  ownerUid: string,
  nicheId: number,
  channelId: number | null = null,
  customFeedUrl?: string,
  topicQuery?: string,
) {
  const client = asDbClient(db);
  const niche = await client.get<{ id: number; name: string }>(
    'SELECT * FROM niches WHERE id = ? AND (owner_uid IS NULL OR owner_uid = ?)',
    [nicheId, ownerUid],
  );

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
      const res = await safeFetchExternalUrl(
        feed.url,
        {
          signal: ctrl.signal,
          headers: { 'User-Agent': 'UniversalAIContentStudio/1.0' },
        },
        { label: 'RSS feed URL', maxRedirects: 3 },
      );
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

  const insertTrendSql =
    client.dialect === 'postgres'
      ? `INSERT INTO trends (
          owner_uid, niche_id, channel_id, topic, source_title, source_url, publisher,
          published_at, fetched_at, verified, verification_note, review_status,
          keywords_json, relevance, trend_score, reliability, summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '[]', ?, ?, ?, ?)
        ON CONFLICT DO NOTHING`
      : `INSERT OR IGNORE INTO trends (
          owner_uid, niche_id, channel_id, topic, source_title, source_url, publisher,
          published_at, fetched_at, verified, verification_note, review_status,
          keywords_json, relevance, trend_score, reliability, summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '[]', ?, ?, ?, ?)`;

  await client.transaction(async (tx) => {
    for (const item of discoveredItems) {
      const info = await tx.run(insertTrendSql, [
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
      ]);
      if (info.changes > 0) discovered++;
      else duplicatesSkipped++;
    }
  });

  return {
    discovered,
    duplicates_skipped: duplicatesSkipped,
    source_count: feedList.length,
    niche: niche.name,
    fetched_at: fetchedAt,
    errors,
  };
}

export interface ChannelPlanFilterContext {
  nicheName: string;
  contentKind?: string;
  contentBrief?: string;
  audience?: string;
  agentGoal?: string;
  usedTopics?: string[];
  usedTrendIds?: number[];
}

export interface TrendFilterCandidate {
  id?: number;
  topic: string;
  source_title: string;
  source_url?: string;
  publisher?: string;
  published_at?: string | null;
  fetched_at?: string;
  summary?: string;
  verified?: number | boolean;
  review_status?: string;
}

const PLAN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'about', 'what', 'when',
  'how', 'why', 'who', 'where', 'will', 'have', 'just', 'more', 'most', 'very', 'here', 'there',
  'daily', 'weekly', 'video', 'videos', 'short', 'shorts', 'reel', 'reels', 'content', 'related',
  'channel', 'post', 'posts', 'spotlight', 'explainer', 'tips', 'guide', 'news', 'latest', 'best',
  'top', 'new', 'clear', 'practical', 'beginners', 'general', 'viewers', 'update', 'updates',
]);

const NICHE_SYNONYM_MAP: Record<string, string[]> = {
  technology: [
    'ai', 'tech', 'software', 'app', 'apps', 'tool', 'tools', 'product', 'device', 'hardware',
    'gadget', 'chip', 'gpu', 'cpu', 'cloud', 'api', 'code', 'coding', 'developer', 'robot',
    'automation', 'model', 'open', 'source', 'browser', 'smartphone', 'laptop', 'release', 'launch',
    'feature', 'update', 'digital', 'cyber', 'compute', 'platform', 'assistant', 'agent',
  ],
  'artificial intelligence': [
    'ai', 'llm', 'agent', 'agents', 'model', 'models', 'gemini', 'openai', 'claude', 'ollama',
    'gpu', 'inference', 'prompt', 'automation', 'coding', 'voice', 'image', 'video', 'tool',
    'workflow', 'benchmark', 'training', 'neural',
  ],
  business: ['startup', 'founder', 'revenue', 'saas', 'b2b', 'growth', 'product', 'company', 'margin', 'customer'],
  finance: ['money', 'tax', 'saving', 'budget', 'invest', 'market', 'credit', 'rate', 'inflation', 'fund'],
  gaming: ['game', 'gaming', 'pc', 'console', 'steam', 'fps', 'patch', 'esports', 'rpg', 'gpu'],
  science: ['research', 'study', 'discovery', 'space', 'nasa', 'physics', 'biology', 'energy', 'climate', 'lab'],
};

function tokenizeMeaningful(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !PLAN_STOPWORDS.has(w));
}

function jaccardOverlap(aTokens: string[], bTokens: string[]): number {
  if (aTokens.length === 0 || bTokens.length === 0) return 0;
  const aSet = new Set(aTokens);
  const bSet = new Set(bTokens);
  let shared = 0;
  for (const t of aSet) {
    if (bSet.has(t)) shared++;
  }
  const union = aSet.size + bSet.size - shared;
  return union > 0 ? shared / union : 0;
}

export function evaluateTrendForChannelPlan(
  item: TrendFilterCandidate,
  ctx: ChannelPlanFilterContext,
): { accepted: boolean; score: number; reason: string } {
  const usedIds = new Set(ctx.usedTrendIds || []);
  if (typeof item.id === 'number' && usedIds.has(item.id)) {
    return { accepted: false, score: -1, reason: 'already_used_trend' };
  }
  if (item.review_status === 'rejected') {
    return { accepted: false, score: -1, reason: 'rejected_trend' };
  }

  const candidateText = `${item.source_title || ''} ${item.topic || ''} ${item.summary || ''}`.trim();
  const candidateTokens = tokenizeMeaningful(candidateText);
  if (candidateTokens.length < 2) {
    return { accepted: false, score: 0, reason: 'too_short' };
  }

  // Duplicate check against prior video titles/topics on the channel
  for (const prev of ctx.usedTopics || []) {
    const prevTokens = tokenizeMeaningful(prev);
    if (jaccardOverlap(candidateTokens, prevTokens) >= 0.42) {
      return { accepted: false, score: -1, reason: 'duplicate_topic' };
    }
  }

  const planCombined = `${ctx.nicheName} ${ctx.contentKind || ''} ${ctx.contentBrief || ''} ${ctx.audience || ''} ${ctx.agentGoal || ''}`.toLowerCase();

  // Reject noisy trading-tip / stock-ticker spam unless channel is finance/trading
  const isFinancePlan = /\b(finance|stock|trading|market|invest|crypto|equity|etf)\b/i.test(planCombined);
  if (
    !isFinancePlan &&
    /\b(how should you trade|trade spotlight|stock market|share price|intraday|nse|bse|sensex|nifty|mutual fund|ipo|etp|etfs?|brokerage|target price|buy or sell)\b/i.test(
      candidateText,
    )
  ) {
    return { accepted: false, score: -10, reason: 'off_plan_stock_tip' };
  }

  // Reject unrelated press releases / academic / agri noise unless channel explicitly targets those
  const isAgriPlan = /\b(poultry|farm|agri|agriculture|livestock|food)\b/i.test(planCombined);
  if (!isAgriPlan && /\b(poultry|livestock|dairy farm|tractor)\b/i.test(candidateText)) {
    return { accepted: false, score: -10, reason: 'off_plan_unrelated_industry' };
  }

  const isCampusPlan = /\b(university|college|campus|student|alumni|admission)\b/i.test(planCombined);
  if (
    !isCampusPlan &&
    /\b(student spotlight|campus spotlight|alumni spotlight|obituary|horoscope|dream11|lottery)\b/i.test(candidateText)
  ) {
    return { accepted: false, score: -10, reason: 'off_plan_pr_noise' };
  }

  const isLegalOrPolicyPlan = /\b(law|legal|policy|politic|court|congress|senate|regulation|antitrust|news|current events)\b/i.test(
    `${ctx.nicheName} ${ctx.contentBrief || ''} ${ctx.audience || ''} ${ctx.agentGoal || ''}`,
  );
  const isSpotlightOrTutorialPlan = /\b(product|tool|spotlight|tutorial|how-to|guide|workflow|apps?|software)\b/i.test(
    `${ctx.contentKind || ''} ${ctx.contentBrief || ''}`,
  );
  if (
    isSpotlightOrTutorialPlan &&
    !isLegalOrPolicyPlan &&
    /\b(testimony|testifies|backfires|lawsuit|antitrust|subpoena|indictment|verdict|trial|hearing|senate|congress|capitol|tariff|litigation|settlement|courtroom|scandal|feud|accused|probe)\b/i.test(
      candidateText,
    )
  ) {
    return { accepted: false, score: -10, reason: 'off_plan_legal_or_corporate_drama' };
  }

  // Score plan alignment
  const planTokens = new Set(tokenizeMeaningful(planCombined));
  const lowerNiche = ctx.nicheName.toLowerCase();
  for (const [key, syns] of Object.entries(NICHE_SYNONYM_MAP)) {
    if (lowerNiche.includes(key) || planCombined.includes(key)) {
      for (const s of syns) planTokens.add(s);
    }
  }
  if (/\b(product|tool|apps?|software|utility)\b/i.test(planCombined)) {
    for (const s of ['tool', 'app', 'product', 'launch', 'release', 'feature', 'workflow', 'software', 'ai', 'gadget', 'review']) {
      planTokens.add(s);
    }
  }

  const candidateSet = new Set(candidateTokens);
  let matchedCount = 0;
  for (const pt of planTokens) {
    if (candidateSet.has(pt)) matchedCount++;
  }

  let score = 0;
  score += Math.min(55, matchedCount * 14);
  if (item.verified) score += 15;
  if (/\b(launch|released|update|tool|app|model|agent|how|guide|new|chip|feature|workflow)\b/i.test(candidateText)) {
    score += 15;
  }

  const pubTime = item.published_at ? Date.parse(item.published_at) : item.fetched_at ? Date.parse(item.fetched_at) : NaN;
  if (Number.isFinite(pubTime)) {
    const ageDays = (Date.now() - pubTime) / 86_400_000;
    if (ageDays <= 7) score += 15;
    else if (ageDays <= 30) score += 8;
  }

  // Enforce minimum plan relevance when a domain brief exists
  if (planTokens.size > 0 && matchedCount === 0 && score < 40) {
    return { accepted: false, score, reason: 'low_plan_relevance' };
  }
  if (score < 30) {
    return { accepted: false, score, reason: 'below_quality_threshold' };
  }

  return { accepted: true, score: Math.min(100, score), reason: 'matches_plan' };
}

export function filterAndScoreTrendsForChannel<T extends TrendFilterCandidate>(
  candidates: T[],
  ctx: ChannelPlanFilterContext,
): {
  accepted: Array<T & { plan_score: number; filter_reason: string }>;
  rejected: Array<{ id?: number; title: string; reason: string; score: number }>;
} {
  const accepted: Array<T & { plan_score: number; filter_reason: string }> = [];
  const rejected: Array<{ id?: number; title: string; reason: string; score: number }> = [];

  for (const c of candidates) {
    const res = evaluateTrendForChannelPlan(c, ctx);
    if (res.accepted) {
      accepted.push({ ...c, plan_score: res.score, filter_reason: res.reason });
    } else {
      rejected.push({
        id: c.id,
        title: (c.source_title || c.topic || '').slice(0, 140),
        reason: res.reason,
        score: res.score,
      });
    }
  }

  accepted.sort((a, b) => b.plan_score - a.plan_score);
  return { accepted, rejected };
}

