import httpx
from ..config import settings

async def generate_script(*, niche: str, topic: str, language: str, style: str, audience: str, duration: int, facts: str = "") -> dict:
    prompt = f"Create original short-form video content. Niche: {niche}. Topic: {topic}. Language: {language}. Style: {style}. Audience: {audience or 'general'}. Duration: {duration}s. Use only these verified notes: {facts or 'No source notes supplied; avoid presenting time-sensitive claims as fact.'}. Return JSON with title, hook, script, description, hashtags. Never invent specific factual claims."
    try:
        async with httpx.AsyncClient(timeout=90) as client:
            response = await client.post(f"{settings.ollama_url.rstrip('/')}/api/generate", json={"model": settings.ollama_model, "prompt": prompt, "stream": False, "format": "json"})
            response.raise_for_status()
            import json
            return json.loads(response.json().get("response", "{}"))
    except (httpx.HTTPError, ValueError, KeyError):
        # Local deterministic copy deck keeps the studio useful offline; clearly tagged as a draft.
        return {"title": topic[:90], "hook": f"Here’s what you should know about {topic}.",
                "script": f"[Draft for review] Let’s look at {topic}. {facts or 'Add verified source notes before publishing.'} What do you think?",
                "description": f"A {style.lower()} short about {topic}. Verify all claims and add sources before publishing.", "hashtags": ["#shorts", f"#{''.join(x.title() for x in niche.split())}"]}
