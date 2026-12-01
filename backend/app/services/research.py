from datetime import datetime, timezone
from urllib.parse import quote_plus
import feedparser, httpx

FEEDS = {
 "technology": ["https://techcrunch.com/feed/", "https://www.theverge.com/rss/index.xml"],
 "artificial intelligence": ["https://techcrunch.com/category/artificial-intelligence/feed/"],
 "gaming": ["https://www.pcgamer.com/rss/"],
 "science": ["https://www.sciencedaily.com/rss/top/science.xml"],
}

async def discover(niche: str, limit: int = 15) -> list[dict]:
    feeds = next((v for k,v in FEEDS.items() if k in niche.lower()), [])
    rows = []
    for url in feeds:
        try:
            async with httpx.AsyncClient(timeout=12, follow_redirects=True) as client:
                response = await client.get(url, headers={"User-Agent":"UniversalAIContentStudio/1.0"})
            response.raise_for_status()
            feed = feedparser.parse(response.text)
            for e in feed.entries[:limit]:
                published = None
                if e.get("published_parsed"):
                    import calendar
                    published = datetime.fromtimestamp(calendar.timegm(e.published_parsed), timezone.utc)
                rows.append({"topic": e.get("title", "Untitled"), "source_url": e.get("link", url), "source_name": feed.feed.get("title", "RSS"), "published_at": published, "summary": (e.get("summary", "") or "")[:1600], "reliability": .75, "relevance": .65, "trend_score": .6})
        except Exception: continue
    return rows
