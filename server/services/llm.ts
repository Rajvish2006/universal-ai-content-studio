import { GoogleGenAI, Type } from '@google/genai';
import { config, redactSecrets, validateOllamaUrl } from '../config.ts';

export interface DraftGenerationInput {
  platform: 'youtube' | 'instagram';
  niche: string;
  topic: string;
  language: string;
  audience: string;
  durationSeconds: number;
  tone: string;
  style: string;
  cta?: string;
  angle?: string;
  sourceMaterial?: {
    title?: string;
    url?: string;
    publisher?: string;
    publishedAt?: string | null;
    summary?: string;
    verified?: boolean;
  } | null;
}

export interface SuggestedScene {
  timestamp_range: string;
  visual_cue: string;
  narration_line: string;
  image_search_query?: string;
  visual_motif?: string;
}

export interface SourcedFact {
  fact: string;
  source_url: string;
}

export interface StructuredDraftOutput {
  title: string;
  hook: string;
  script: string;
  description: string;
  hashtags: string[];
  suggested_scenes: SuggestedScene[];
  sourced_facts: SourcedFact[];
  creative_suggestions: string[];
  claims_to_check: string[];
  cited_source_urls: string[];
  provider: 'gemini' | 'ollama';
  model: string;
}

export interface AvailableModelInfo {
  id: string;
  displayName: string;
  provider: 'gemini' | 'ollama';
  tier: 'free' | 'paid';
  supportedActions?: string[];
}

export const PAID_ONLY_GEMINI_MODELS = new Set([
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-argon',
  'gemini-3-pro-image',
  'gemini-nano-banana-2.1',
  'gemini-3.1-flash-lite-image',
  'gemini-omni-1.2-flash',
  'genie-4',
  'lyria-3-clip-preview',
  'lyria-3-pro-preview',
]);

export function isPaidOnlyGeminiModel(modelId: string): boolean {
  const clean = modelId.trim().replace(/^models\//, '').toLowerCase();
  if (PAID_ONLY_GEMINI_MODELS.has(clean)) return true;
  return /^(gemini-4-(carbon|neon|argon)|veo-|lyria-|genie-|.*-pro-image)/.test(clean);
}

export class ProviderError extends Error {
  status: number;
  code: string;
  retryable: boolean;

  constructor(message: string, status = 502, code = 'PROVIDER_ERROR', retryable = false) {
    super(redactSecrets(message));
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export interface LLMProvider {
  readonly name: 'gemini' | 'ollama';
  listModels(options?: { freeTierOnly?: boolean }): Promise<AvailableModelInfo[]>;
  generateDraft(
    input: DraftGenerationInput,
    modelOverride?: string,
    options?: { freeTierOnly?: boolean },
  ): Promise<StructuredDraftOutput>;
}

function buildDraftPrompt(input: DraftGenerationInput): string {
  const durationSec = Math.min(180, Math.max(10, Number(input.durationSeconds) || 35));
  const targetWords = Math.max(70, Math.round(durationSec * 2.6));
  const minWords = Math.max(55, Math.round(targetWords * 0.85));
  const maxWords = Math.round(targetWords * 1.25);
  const sceneCount = Math.min(8, Math.max(4, Math.round(durationSec / 7)));

  const sourceBlock = input.sourceMaterial
    ? [
        'SOURCE MATERIAL (preserve exact source URLs; mark unverified details in claims_to_check):',
        `- Title: ${input.sourceMaterial.title || 'N/A'}`,
        `- URL: ${input.sourceMaterial.url || 'N/A'}`,
        `- Publisher: ${input.sourceMaterial.publisher || 'Unknown'}`,
        `- Published At: ${input.sourceMaterial.publishedAt || 'Unknown'}`,
        `- Verified Source Status: ${input.sourceMaterial.verified ? 'Verified RSS/publisher entry' : 'Unverified or partial metadata'}`,
        `- Summary: ${input.sourceMaterial.summary || 'None provided'}`,
      ].join('\n')
    : 'SOURCE MATERIAL: None provided. Treat factual assertions carefully and list any factual statements in claims_to_check.';

  return [
    `Create a rich, deeply engaging, ready-to-produce short-form video production package for ${input.platform === 'youtube' ? 'YouTube Shorts' : 'Instagram Reels'}.`,
    `Niche: ${input.niche}`,
    `Topic: ${input.topic}`,
    `Language: ${input.language}`,
    `Target audience: ${input.audience || 'General viewers interested in ' + input.niche}`,
    `Target duration: ${durationSec} seconds (aim for ${minWords}-${maxWords} spoken words total)`,
    `Tone: ${input.tone || 'Clear and informative'}`,
    `Style: ${input.style || 'Educational'}`,
    input.angle ? `Key angle / viewer question to answer: ${input.angle}` : '',
    input.cta ? `Requested Call-To-Action (CTA): ${input.cta}` : '',
    sourceBlock,
    '',
    'Strict quality & output rules:',
    '- Return valid JSON matching the requested schema.',
    '- "hook": 1-2 curiosity-driven spoken sentences (12-25 words) engineered to stop scrolling in the first 3 seconds.',
    `- "script": Write a complete, detailed spoken voiceover (${minWords}-${maxWords} words) formatted as natural spoken sentences (NO stage directions, NO brackets, NO timestamps). Cover 4 clear narrative beats: (1) Attention-grabbing hook, (2) Why it matters right now with concrete stakes, (3) 3 specific insights, numbers, steps, or real-world examples (never vague filler or single-sentence summaries), and (4) Punchy takeaway + clear CTA.`,
    '- "description": Write a helpful 3-4 sentence social caption (at least 160 characters) summarizing the concrete takeaways, asking a viewer engagement question, and reinforcing the CTA.',
    '- "hashtags": Provide 5 to 8 relevant topic + niche hashtags.',
    `- "suggested_scenes": Provide ${sceneCount} sequential scenes spanning 0-${durationSec}s cleanly (e.g. "0-7s", "7-14s", ... — NEVER repeat "0-5s" on every scene). Each scene MUST have:`,
    `    * "timestamp_range": sequential non-overlapping time slice covering 0-${durationSec}s`,
    '    * "narration_line": the ACTUAL full spoken sentence(s) from the script for that scene (14-28 words — NEVER a 2-word heading or title!)',
    '    * "visual_cue": concrete visual action or graphic to show on screen',
    '    * "image_search_query": 2-5 specific English search words for sourcing a matching real scene photo',
    '    * "visual_motif": concise 1-3 word motif label',
    '- "sourced_facts": ONLY facts directly grounded in the provided source material with its exact source_url (empty array if no source material).',
    '- "creative_suggestions": Provide 3 to 5 specific visual, pacing, caption emphasis, or retention suggestions (never leave this empty).',
    '- "claims_to_check": List concrete stats, dates, figures, or factual claims the creator should verify before uploading.',
    '- "cited_source_urls": ONLY URLs actually present in the source material (empty array if none were provided). Never invent URLs.',
    '- Do not include internal reasoning or chain-of-thought.',
  ].join('\n');
}

function countWords(text: string): number {
  return String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function splitScriptIntoSceneLines(scriptText: string, sceneCount: number): string[] {
  const clean = String(scriptText || '').replace(/\s+/g, ' ').trim();
  if (!clean || sceneCount <= 0) return [];
  const sentences = clean
    .split(/(?<=[.!?।])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length >= sceneCount) {
    const out: string[] = [];
    for (let i = 0; i < sceneCount; i++) {
      const startIdx = Math.floor((i * sentences.length) / sceneCount);
      const endIdx = i === sceneCount - 1 ? sentences.length : Math.floor(((i + 1) * sentences.length) / sceneCount);
      out.push(sentences.slice(startIdx, Math.max(startIdx + 1, endIdx)).join(' '));
    }
    return out;
  }
  const words = clean.split(' ').filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < sceneCount; i++) {
    const startIdx = Math.floor((i * words.length) / sceneCount);
    const endIdx = i === sceneCount - 1 ? words.length : Math.floor(((i + 1) * words.length) / sceneCount);
    out.push(words.slice(startIdx, endIdx).join(' '));
  }
  return out;
}

export function validateStructuredDraftPayload(
  raw: unknown,
  provider: 'gemini' | 'ollama',
  model: string,
  allowedSourceUrl?: string,
  targetDurationSeconds = 35,
): StructuredDraftOutput {
  if (!raw || typeof raw !== 'object') {
    throw new ProviderError('Model returned malformed non-object JSON output.', 502, 'MALFORMED_OUTPUT', true);
  }
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  const hook = typeof obj.hook === 'string' ? obj.hook.trim() : '';
  const script = typeof obj.script === 'string' ? obj.script.trim() : '';
  let description = typeof obj.description === 'string' ? obj.description.trim() : '';

  if (!title || !script) {
    throw new ProviderError(
      'Model output missed required "title" or "script" fields.',
      502,
      'INVALID_SCHEMA_OUTPUT',
      true,
    );
  }

  const durationSec = Math.min(180, Math.max(10, Number(targetDurationSeconds) || 35));

  const hashtags = Array.isArray(obj.hashtags)
    ? obj.hashtags
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .slice(0, 20)
        .map((x) => (x.startsWith('#') ? x.trim() : `#${x.trim()}`))
    : [];

  let suggested_scenes: SuggestedScene[] = Array.isArray(obj.suggested_scenes)
    ? obj.suggested_scenes
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .slice(0, 12)
        .map((s) => ({
          timestamp_range: String(s.timestamp_range || '').slice(0, 40),
          visual_cue: String(s.visual_cue || '').slice(0, 300),
          narration_line: String(s.narration_line || '').slice(0, 500),
          image_search_query: typeof s.image_search_query === 'string' ? s.image_search_query.trim().slice(0, 120) : undefined,
          visual_motif: typeof s.visual_motif === 'string' ? s.visual_motif.trim().slice(0, 60) : undefined,
        }))
    : [];

  // Synthesize sequential scenes if model omitted suggested_scenes completely
  if (suggested_scenes.length === 0 && script) {
    const defaultCount = Math.min(6, Math.max(4, Math.round(durationSec / 8)));
    const lines = splitScriptIntoSceneLines([hook, script].filter(Boolean).join(' '), defaultCount).filter(Boolean);
    suggested_scenes = lines.map((line, idx) => {
      const startSec = Math.round((idx * durationSec) / lines.length);
      const endSec = Math.max(startSec + 1, Math.round(((idx + 1) * durationSec) / lines.length));
      return {
        timestamp_range: `${startSec}-${endSec}s`,
        visual_cue: idx === 0 ? `Bold hook visual for "${title.slice(0, 60)}"` : `Visual illustration supporting scene ${idx + 1}: ${line.slice(0, 80)}`,
        narration_line: line.slice(0, 500),
        image_search_query: title.replace(/[^a-zA-Z0-9\s]/g, ' ').trim().split(/\s+/).slice(0, 4).join(' ') || 'creator studio technology',
      };
    });
  }

  // Normalize duplicate or missing timestamps (e.g. small models repeating "0-5s" on every scene)
  if (suggested_scenes.length > 0) {
    const uniqueRanges = new Set(suggested_scenes.map((s) => s.timestamp_range.trim()).filter(Boolean));
    const needsRenumbering =
      uniqueRanges.size < suggested_scenes.length ||
      suggested_scenes.some((s) => !/^\d+\s*-\s*\d+\s*s?$/i.test(s.timestamp_range.trim()));

    if (needsRenumbering) {
      suggested_scenes = suggested_scenes.map((s, idx) => {
        const startSec = Math.round((idx * durationSec) / suggested_scenes.length);
        const endSec = Math.max(startSec + 1, Math.round(((idx + 1) * durationSec) / suggested_scenes.length));
        return {
          ...s,
          timestamp_range: `${startSec}-${endSec}s`,
        };
      });
    }

    // If scenes only contain tiny 1-4 word section headings while script is rich, sync real spoken lines
    const totalNarrationWords = suggested_scenes.reduce((acc, s) => acc + countWords(s.narration_line), 0);
    const scriptWords = countWords(script);
    if (scriptWords >= 25 && (totalNarrationWords < Math.round(scriptWords * 0.5) || suggested_scenes.every((s) => countWords(s.narration_line) <= 4))) {
      const distributed = splitScriptIntoSceneLines([hook, script].filter(Boolean).join(' '), suggested_scenes.length);
      suggested_scenes = suggested_scenes.map((s, idx) => ({
        ...s,
        narration_line: distributed[idx] || s.narration_line,
      }));
    }
  }

  const sourced_facts: SourcedFact[] = Array.isArray(obj.sourced_facts)
    ? obj.sourced_facts
        .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
        .slice(0, 15)
        .map((f) => ({
          fact: String(f.fact || '').trim(),
          source_url: String(f.source_url || allowedSourceUrl || '').trim(),
        }))
        .filter((f) => f.fact.length > 0)
    : [];

  let creative_suggestions = Array.isArray(obj.creative_suggestions)
    ? obj.creative_suggestions.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 15)
    : [];
  if (creative_suggestions.length === 0) {
    creative_suggestions = [
      hook ? `Open on bold on-screen text highlighting: "${hook.slice(0, 80)}"` : 'Open the first 3 seconds with a bold on-screen question hook.',
      suggested_scenes[0]?.visual_cue
        ? `Lead visually with: ${suggested_scenes[0].visual_cue.slice(0, 100)}`
        : 'Use high-contrast kinetic captions synced with crisp scene cuts every 5-7 seconds.',
      'Pin a viewer question in comments to boost replies and watch-time loop rate.',
    ];
  }

  if (!description && script) {
    description = [hook, script].filter(Boolean).join(' ').slice(0, 480);
  }

  const claims_to_check = Array.isArray(obj.claims_to_check)
    ? obj.claims_to_check.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 20)
    : [];

  const rawCited = Array.isArray(obj.cited_source_urls)
    ? obj.cited_source_urls.filter((x): x is string => typeof x === 'string' && /^https?:\/\//i.test(x.trim()))
    : [];
  const citedSet = new Set<string>(rawCited.map((u) => u.trim()));
  if (allowedSourceUrl && /^https?:\/\//i.test(allowedSourceUrl)) {
    citedSet.add(allowedSourceUrl);
  }

  return {
    title: title.slice(0, 200),
    hook: hook.slice(0, 500),
    script: script.slice(0, 8000),
    description: description.slice(0, 4000),
    hashtags,
    suggested_scenes,
    sourced_facts,
    creative_suggestions,
    claims_to_check,
    cited_source_urls: Array.from(citedSet),
    provider,
    model,
  };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ProviderError(timeoutMessage, 504, 'TIMEOUT', true)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class GeminiProvider implements LLMProvider {
  readonly name = 'gemini' as const;
  private client: GoogleGenAI | null;
  private defaultModel: string;

  constructor(apiKey: string = config.geminiApiKey, defaultModel: string = config.geminiModel) {
    this.defaultModel = defaultModel.trim();
    this.client = apiKey
      ? new GoogleGenAI({
          apiKey,
          httpOptions: {
            headers: {
              'User-Agent': 'aistudio-build',
            },
          },
        })
      : null;
  }

  async listModels(options?: { freeTierOnly?: boolean }): Promise<AvailableModelInfo[]> {
    if (!this.client) {
      throw new ProviderError(
        'GEMINI_API_KEY is not configured in server environment secrets.',
        503,
        'MISSING_GEMINI_KEY',
        false,
      );
    }
    try {
      const pager = await withTimeout(this.client.models.list(), 15000, 'Timed out listing Gemini models');
      const models: AvailableModelInfo[] = [];
      for await (const m of pager) {
        const actions = Array.isArray(m.supportedActions) ? m.supportedActions : [];
        if (actions.length === 0 || actions.includes('generateContent')) {
          const cleanId = String(m.name || '').replace(/^models\//, '');
          if (cleanId) {
            const tier: 'free' | 'paid' = isPaidOnlyGeminiModel(cleanId) ? 'paid' : 'free';
            if (options?.freeTierOnly && tier === 'paid') continue;
            models.push({
              id: cleanId,
              displayName: String(m.displayName || cleanId),
              provider: 'gemini',
              tier,
              supportedActions: actions,
            });
          }
        }
      }
      return models;
    } catch (err) {
      throw this.classifyGeminiError(err, 'listModels');
    }
  }

  async generateDraft(
    input: DraftGenerationInput,
    modelOverride?: string,
    options?: { freeTierOnly?: boolean },
  ): Promise<StructuredDraftOutput> {
    if (!this.client) {
      throw new ProviderError(
        'Gemini provider selected, but GEMINI_API_KEY is not configured in server secrets.',
        503,
        'MISSING_GEMINI_KEY',
        false,
      );
    }
    const modelId = (modelOverride || this.defaultModel || '').trim().replace(/^models\//, '');
    if (!modelId) {
      throw new ProviderError(
        'GEMINI_MODEL is not configured. Set GEMINI_MODEL in environment variables or choose a free-tier model from /api/ai/models.',
        422,
        'MISSING_GEMINI_MODEL',
        false,
      );
    }
    if (options?.freeTierOnly && isPaidOnlyGeminiModel(modelId)) {
      throw new ProviderError(
        `Model "${modelId}" requires a paid Gemini API billing tier and is blocked while All-Free Mode is active. Choose a free-tier model or disable All-Free Mode in Settings.`,
        403,
        'PAID_MODEL_BLOCKED',
        false,
      );
    }

    const requestStructuredJson = async (promptText: string): Promise<StructuredDraftOutput> => {
      const maxAttempts = 2;
      let lastError: ProviderError | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const response = await withTimeout(
            this.client!.models.generateContent({
              model: modelId,
              contents: promptText,
              config: {
                systemInstruction:
                  'You are an expert short-form video writer, storyteller, and creative director. Write rich, detailed spoken scripts with concrete facts/examples, comprehensive multi-sentence descriptions, full spoken scene narration lines, and practical creative notes. Output strict JSON only. Do not invent facts or URLs. Never output reasoning steps.',
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    hook: { type: Type.STRING },
                    script: { type: Type.STRING },
                    description: { type: Type.STRING },
                    hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
                    suggested_scenes: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          timestamp_range: { type: Type.STRING },
                          visual_cue: { type: Type.STRING },
                          narration_line: { type: Type.STRING },
                          image_search_query: { type: Type.STRING },
                          visual_motif: { type: Type.STRING },
                        },
                        required: ['timestamp_range', 'visual_cue', 'narration_line', 'image_search_query'],
                      },
                    },
                    sourced_facts: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          fact: { type: Type.STRING },
                          source_url: { type: Type.STRING },
                        },
                        required: ['fact', 'source_url'],
                      },
                    },
                    creative_suggestions: { type: Type.ARRAY, items: { type: Type.STRING } },
                    claims_to_check: { type: Type.ARRAY, items: { type: Type.STRING } },
                    cited_source_urls: { type: Type.ARRAY, items: { type: Type.STRING } },
                  },
                  required: [
                    'title',
                    'hook',
                    'script',
                    'description',
                    'hashtags',
                    'suggested_scenes',
                    'sourced_facts',
                    'creative_suggestions',
                    'claims_to_check',
                    'cited_source_urls',
                  ],
                },
              },
            }),
            35000,
            `Gemini request timed out using model "${modelId}".`,
          );

          const text = (response.text ?? '').trim();
          if (!text) {
            throw new ProviderError('Gemini returned an empty response body.', 502, 'EMPTY_OUTPUT', true);
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            throw new ProviderError('Gemini returned malformed JSON output.', 502, 'MALFORMED_OUTPUT', true);
          }
          return validateStructuredDraftPayload(parsed, 'gemini', modelId, input.sourceMaterial?.url, input.durationSeconds);
        } catch (err) {
          const classified = err instanceof ProviderError ? err : this.classifyGeminiError(err, modelId);
          lastError = classified;
          if (!classified.retryable || attempt === maxAttempts) {
            throw classified;
          }
          await new Promise((r) => setTimeout(r, 800 * attempt));
        }
      }
      throw lastError || new ProviderError('Gemini draft generation failed.', 502, 'PROVIDER_ERROR', false);
    };

    const baseDraft = await requestStructuredJson(buildDraftPrompt(input));
    const durationSec = Math.min(180, Math.max(10, Number(input.durationSeconds) || 35));
    const targetWords = Math.max(70, Math.round(durationSec * 2.6));
    const currentWords = countWords(baseDraft.script);
    const needsExpansion =
      currentWords < Math.max(55, Math.round(targetWords * 0.72)) ||
      baseDraft.suggested_scenes.length < 4 ||
      baseDraft.description.length < 120 ||
      baseDraft.hashtags.length < 4;

    if (needsExpansion) {
      try {
        const expandPrompt = [
          `Expand and enrich this short-form video JSON draft so it is deep, concrete, and full-length for a ${durationSec}-second video (~${targetWords} spoken words).`,
          'Rules:',
          `- Expand "script" to ${Math.round(targetWords * 0.85)}-${Math.round(targetWords * 1.25)} natural spoken words covering: strong hook, why it matters, 3 specific concrete insights/steps/examples, and clear CTA.`,
          `- Provide ${Math.min(7, Math.max(4, Math.round(durationSec / 7)))} sequential "suggested_scenes" spanning 0-${durationSec}s (e.g. 0-7s, 7-14s, ...), with full spoken sentences in "narration_line" (14-28 words each, NOT short headings), specific "visual_cue", and 2-5 word English "image_search_query" phrases.`,
          '- Write a detailed 3-4 sentence "description" (>= 160 characters), 5-8 relevant "hashtags", 3-5 practical "creative_suggestions", and concrete "claims_to_check".',
          `Preserve exact source URLs only: ${JSON.stringify(baseDraft.cited_source_urls)}`,
          '',
          `Current thin draft JSON:\n${JSON.stringify(baseDraft)}`,
        ].join('\n');

        const enriched = await requestStructuredJson(expandPrompt);
        return {
          ...enriched,
          hook: enriched.hook.length >= baseDraft.hook.length ? enriched.hook : baseDraft.hook,
          script: countWords(enriched.script) >= currentWords ? enriched.script : baseDraft.script,
          description: enriched.description.length >= baseDraft.description.length ? enriched.description : baseDraft.description,
          hashtags: enriched.hashtags.length >= baseDraft.hashtags.length ? enriched.hashtags : baseDraft.hashtags,
          suggested_scenes:
            enriched.suggested_scenes.length >= baseDraft.suggested_scenes.length
              ? enriched.suggested_scenes
              : baseDraft.suggested_scenes,
          creative_suggestions:
            enriched.creative_suggestions.length >= baseDraft.creative_suggestions.length
              ? enriched.creative_suggestions
              : baseDraft.creative_suggestions,
          claims_to_check:
            enriched.claims_to_check.length >= baseDraft.claims_to_check.length
              ? enriched.claims_to_check
              : baseDraft.claims_to_check,
          sourced_facts: enriched.sourced_facts.length >= baseDraft.sourced_facts.length ? enriched.sourced_facts : baseDraft.sourced_facts,
          cited_source_urls: Array.from(new Set([...baseDraft.cited_source_urls, ...enriched.cited_source_urls])),
        };
      } catch {
        // Preserve valid baseDraft if enrichment fails (e.g. transient rate limit)
      }
    }

    return baseDraft;
  }

  private classifyGeminiError(err: unknown, modelId: string): ProviderError {
    const raw = err instanceof Error ? err.message : String(err);
    const msg = redactSecrets(raw);
    if (/404|NOT_FOUND|not found|is not supported/i.test(msg)) {
      return new ProviderError(
        `Configured Gemini model "${modelId}" is unsupported or unavailable for this API key. Check available models in Settings and update GEMINI_MODEL. No silent fallback was used.`,
        400,
        'UNSUPPORTED_MODEL',
        false,
      );
    }
    if (/429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg)) {
      return new ProviderError(
        'Gemini API rate limit or quota exceeded (429). Retry shortly or check your API billing tier.',
        429,
        'RATE_LIMITED',
        true,
      );
    }
    if (/401|403|PERMISSION_DENIED|API_KEY_INVALID|invalid api key/i.test(msg)) {
      return new ProviderError(
        'Gemini API key was rejected (401/403). Verify GEMINI_API_KEY in server Secrets.',
        403,
        'INVALID_API_KEY',
        false,
      );
    }
    if (/timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|fetch failed/i.test(msg)) {
      return new ProviderError(`Gemini network/provider outage: ${msg.slice(0, 240)}`, 503, 'PROVIDER_OUTAGE', true);
    }
    return new ProviderError(`Gemini error: ${msg.slice(0, 300)}`, 502, 'PROVIDER_ERROR', false);
  }
}

function isLocalhostOllamaUrl(baseUrl: string): boolean {
  try {
    const h = new URL(baseUrl).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
  } catch {
    return false;
  }
}

function parseOllamaErrorDetail(rawText: string): string {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // non-JSON body (e.g. Cloudflare / proxy HTML error page)
  }
  if (/<!doctype html|<html/i.test(trimmed)) {
    if (/Error\s*1033|Cloudflare Tunnel error/i.test(trimmed)) {
      return 'Cloudflare Tunnel Error 1033 (tunnel offline or closed on your PC)';
    }
    if (/Error\s*1016/i.test(trimmed)) {
      return 'Cloudflare DNS Error 1016 (tunnel DNS could not resolve)';
    }
    if (/ERR_NGROK|ngrok/i.test(trimmed)) {
      return 'ngrok tunnel is offline or expired';
    }
    const titleMatch = trimmed.match(/<title>([^<]+)<\/title>/i);
    if (titleMatch?.[1]) {
      return titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 140);
    }
    return 'Tunnel returned an HTML error page instead of Ollama JSON';
  }
  return trimmed.slice(0, 260);
}

function formatOllamaHttpError(status: number, rawText: string, baseUrl: string): ProviderError {
  const detail = parseOllamaErrorDetail(rawText);
  if (status === 403) {
    return new ProviderError(
      'Ollama returned HTTP 403 Forbidden. Restart Cloudflare Tunnel with: cloudflared tunnel --url http://localhost:11434 --http-host-header="localhost:11434" (and set OLLAMA_ORIGINS="*").',
      403,
      'OLLAMA_FORBIDDEN',
      false,
    );
  }
  if (status === 530 || /1033|Tunnel error/i.test(detail)) {
    return new ProviderError(
      `Cloudflare Tunnel at ${baseUrl} is offline (HTTP 530 / Error 1033). Start cloudflared on your PC with: cloudflared tunnel --url http://localhost:11434 --http-host-header="localhost:11434" and paste the new https://...trycloudflare.com URL.`,
      503,
      'OLLAMA_TUNNEL_OFFLINE',
      true,
    );
  }
  if (status === 502 || status === 504) {
    return new ProviderError(
      `Tunnel at ${baseUrl} responded (HTTP ${status}), but local Ollama is not running on port 11434. Start Ollama ("ollama serve") on your machine.`,
      502,
      'OLLAMA_LOCAL_DOWN',
      true,
    );
  }
  return new ProviderError(
    `Ollama returned HTTP ${status}${detail ? `: ${detail}` : '.'}`,
    status === 429 ? 429 : status >= 400 && status < 500 ? status : 502,
    'PROVIDER_OUTAGE',
    status >= 500 || status === 429,
  );
}

function formatOllamaNetworkError(err: unknown, baseUrl: string): ProviderError {
  const raw = redactSecrets(err);
  if (isLocalhostOllamaUrl(baseUrl)) {
    return new ProviderError(
      `Could not reach ${baseUrl} from the studio server. When running this app in the cloud, "localhost / 127.0.0.1" refers to the cloud server rather than your computer — run "cloudflared tunnel --url http://localhost:11434 --http-host-header=\\"localhost:11434\\"" and paste the https://...trycloudflare.com URL instead.`,
      503,
      'OLLAMA_LOCALHOST_UNREACHABLE',
      false,
    );
  }
  if (/abort|timed out|timeout/i.test(raw)) {
    return new ProviderError(
      `Timed out connecting to Ollama at ${baseUrl}. Make sure your computer is awake, Ollama is running ("ollama serve"), and your tunnel terminal is open.`,
      504,
      'OLLAMA_TIMEOUT',
      true,
    );
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(raw)) {
    return new ProviderError(
      `Could not resolve ${baseUrl} (DNS not found). Quick Cloudflare tunnel URLs expire when closed — restart cloudflared and paste the new URL.`,
      503,
      'OLLAMA_DNS_UNRESOLVED',
      true,
    );
  }
  return new ProviderError(
    `Could not connect to Ollama at ${baseUrl} (${raw}). Verify Ollama ("ollama serve") and your tunnel are both running.`,
    503,
    'PROVIDER_OUTAGE',
    true,
  );
}

const OLLAMA_HEADERS = {
  Accept: 'application/json',
  'ngrok-skip-browser-warning': 'true',
};

export function extractJsonFromModelText(rawText: string): unknown {
  const stripped = String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```json\s*/gi, '```')
    .replace(/```/g, '')
    .trim();
  if (!stripped) {
    throw new ProviderError('Model returned an empty output body.', 502, 'EMPTY_OUTPUT', true);
  }
  try {
    return JSON.parse(stripped);
  } catch {
    const firstBrace = stripped.indexOf('{');
    const lastBrace = stripped.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const candidate = stripped.slice(firstBrace, lastBrace + 1);
      try {
        return JSON.parse(candidate);
      } catch {
        // fall through to malformed error
      }
    }
    throw new ProviderError('Ollama returned malformed JSON output.', 502, 'MALFORMED_OUTPUT', true);
  }
}

export class OllamaProvider implements LLMProvider {
  readonly name = 'ollama' as const;
  private baseUrl: string;
  private defaultModel: string;

  constructor(baseUrl: string = config.ollamaUrl, defaultModel: string = config.ollamaModel) {
    this.baseUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
    this.defaultModel = defaultModel.trim();
  }

  getNormalizedBaseUrl(): string {
    return this.getValidatedBaseUrl();
  }

  private getValidatedBaseUrl(): string {
    if (!this.baseUrl) {
      throw new ProviderError(
        'Ollama URL is not configured. Paste your tunnel or local URL (e.g. https://...trycloudflare.com or http://127.0.0.1:11434) in Settings.',
        503,
        'MISSING_OLLAMA_URL',
        false,
      );
    }
    try {
      return validateOllamaUrl(this.baseUrl);
    } catch (err) {
      throw new ProviderError(err instanceof Error ? err.message : 'Invalid Ollama URL.', 400, 'INVALID_OLLAMA_URL', false);
    }
  }

  async listModels(): Promise<AvailableModelInfo[]> {
    const baseUrl = this.getValidatedBaseUrl();
    const maxAttempts = isLocalhostOllamaUrl(baseUrl) ? 1 : 2;
    let lastError: ProviderError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      try {
        const res = await fetch(`${baseUrl}/api/tags`, {
          signal: ctrl.signal,
          headers: OLLAMA_HEADERS,
        });
        if (!res.ok) {
          const rawText = await res.text().catch(() => '');
          throw formatOllamaHttpError(res.status, rawText, baseUrl);
        }
        const rawJson = await res.text();
        let data: { models?: Array<{ name?: string }> };
        try {
          data = JSON.parse(rawJson) as { models?: Array<{ name?: string }> };
        } catch {
          throw formatOllamaHttpError(502, rawJson, baseUrl);
        }
        return (data.models || [])
          .map((m) => String(m.name || '').trim())
          .filter(Boolean)
          .map((id) => ({ id, displayName: id, provider: 'ollama' as const, tier: 'free' as const }));
      } catch (err) {
        const formatted = err instanceof ProviderError ? err : formatOllamaNetworkError(err, baseUrl);
        lastError = formatted;
        // Retry once quickly on transient DNS/network hiccup (never retry 4xx like 403)
        if (!formatted.retryable || attempt === maxAttempts) {
          throw formatted;
        }
        await new Promise((r) => setTimeout(r, 350));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new ProviderError(`Could not connect to Ollama at ${baseUrl}.`, 503, 'PROVIDER_OUTAGE', true);
  }

  async testConnection(): Promise<{
    normalizedUrl: string;
    models: AvailableModelInfo[];
    resolvedModel: string;
    latencyMs: number;
    warning: string | null;
  }> {
    const started = Date.now();
    const normalizedUrl = this.getValidatedBaseUrl();
    const models = await this.listModels();
    const latencyMs = Math.max(1, Date.now() - started);

    let resolvedModel = this.defaultModel;
    let warning: string | null = null;

    if (models.length === 0) {
      warning = 'Connected to Ollama, but no models are installed yet. Run "ollama pull llama3.2" on your computer.';
    } else if (!this.defaultModel) {
      const nonEmbed = models.filter((m) => !/embed|nomic|mxbai|bge/i.test(m.id));
      resolvedModel = (nonEmbed[0] || models[0]).id;
    } else {
      const lower = this.defaultModel.toLowerCase();
      const matched =
        models.find((m) => m.id.toLowerCase() === lower) ||
        models.find((m) => m.id.toLowerCase() === `${lower}:latest`) ||
        models.find((m) => m.id.toLowerCase().startsWith(`${lower}:`));
      if (matched) {
        resolvedModel = matched.id;
      } else {
        const nonEmbed = models.filter((m) => !/embed|nomic|mxbai|bge/i.test(m.id));
        resolvedModel = (nonEmbed[0] || models[0]).id;
        warning = `Model "${this.defaultModel}" is not pulled on this server — using available model "${resolvedModel}" instead.`;
      }
    }

    return {
      normalizedUrl,
      models,
      resolvedModel,
      latencyMs,
      warning,
    };
  }

  private async resolveAvailableModel(baseUrl: string, requestedModel: string): Promise<string> {
    try {
      const tags = await this.listModels();
      if (tags.length === 0) return requestedModel;
      const lower = requestedModel.toLowerCase();
      const exact = tags.find((m) => m.id.toLowerCase() === lower);
      if (exact) return exact.id;
      const withLatest = tags.find((m) => m.id.toLowerCase() === `${lower}:latest`);
      if (withLatest) return withLatest.id;
      const prefix = tags.find((m) => m.id.toLowerCase().startsWith(`${lower}:`));
      if (prefix) return prefix.id;
      const nonEmbed = tags.filter((m) => !/embed|nomic|mxbai|bge/i.test(m.id));
      if (nonEmbed.length > 0 && lower === 'llama3.2') {
        // Auto-pick first chat/generation model if generic default llama3.2 was never pulled
        return nonEmbed[0].id;
      }
      throw new ProviderError(
        `Ollama model "${requestedModel}" is not installed on ${baseUrl}. Available models: ${tags.map((t) => t.id).join(', ')}`,
        400,
        'UNSUPPORTED_MODEL',
        false,
      );
    } catch (err) {
      if (err instanceof ProviderError && err.code === 'UNSUPPORTED_MODEL') throw err;
      return requestedModel;
    }
  }

  private async callOllamaCompletion(
    baseUrl: string,
    endpoint: '/api/generate' | '/api/chat',
    body: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; errorDetail: string; text: string }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    const payload = {
      ...body,
      options: {
        temperature: 0.7,
        num_predict: 2200,
        ...((body.options as Record<string, unknown> | undefined) || {}),
      },
    };
    try {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...OLLAMA_HEADERS },
        signal: ctrl.signal,
        body: JSON.stringify(payload),
      });
      if (res.status === 403 || res.status === 530) {
        const rawText = await res.text().catch(() => '');
        throw formatOllamaHttpError(res.status, rawText, baseUrl);
      }
      const rawText = await res.text().catch(() => '');
      if (!res.ok) {
        return { ok: false, status: res.status, errorDetail: parseOllamaErrorDetail(rawText), text: '' };
      }
      let jsonBody: { response?: string; message?: { content?: string }; error?: string } = {};
      try {
        jsonBody = JSON.parse(rawText) as typeof jsonBody;
      } catch {
        return { ok: false, status: 502, errorDetail: parseOllamaErrorDetail(rawText) || 'Ollama returned invalid JSON wrapper.', text: '' };
      }
      if (jsonBody.error) {
        return { ok: false, status: 400, errorDetail: String(jsonBody.error), text: '' };
      }
      const content = endpoint === '/api/chat' ? jsonBody.message?.content || jsonBody.response || '' : jsonBody.response || '';
      return { ok: true, status: res.status, errorDetail: '', text: String(content) };
    } finally {
      clearTimeout(timer);
    }
  }

  async generateJson(
    systemText: string,
    promptText: string,
    modelOverride?: string,
  ): Promise<{ data: Record<string, unknown>; model: string }> {
    const baseUrl = this.getValidatedBaseUrl();
    const requestedModel = (modelOverride || this.defaultModel || 'llama3.2').trim();
    const modelId = await this.resolveAvailableModel(baseUrl, requestedModel);

    let attempt = await this.callOllamaCompletion(baseUrl, '/api/chat', {
      model: modelId,
      messages: [
        { role: 'system', content: systemText },
        { role: 'user', content: promptText },
      ],
      format: 'json',
      stream: false,
    });
    if (!attempt.ok && [400, 404, 422].includes(attempt.status)) {
      attempt = await this.callOllamaCompletion(baseUrl, '/api/chat', {
        model: modelId,
        messages: [
          { role: 'system', content: systemText },
          { role: 'user', content: promptText },
        ],
        stream: false,
      });
    }
    if (!attempt.ok) {
      throw formatOllamaHttpError(attempt.status, attempt.errorDetail, baseUrl);
    }
    const parsed = extractJsonFromModelText(attempt.text);
    if (!parsed || typeof parsed !== 'object') {
      throw new ProviderError('Ollama returned malformed JSON object.', 502, 'MALFORMED_OUTPUT', true);
    }
    return { data: parsed as Record<string, unknown>, model: modelId };
  }

  async generateDraft(
    input: DraftGenerationInput,
    modelOverride?: string,
    _options?: { freeTierOnly?: boolean },
  ): Promise<StructuredDraftOutput> {
    const baseUrl = this.getValidatedBaseUrl();
    const requestedModel = (modelOverride || this.defaultModel || '').trim();
    if (!requestedModel) {
      throw new ProviderError('OLLAMA_MODEL is not configured.', 422, 'MISSING_OLLAMA_MODEL', false);
    }

    const promptText =
      buildDraftPrompt(input) +
      '\nReturn ONLY a valid JSON object with keys: title, hook, script, description, hashtags, suggested_scenes, sourced_facts, creative_suggestions, claims_to_check, cited_source_urls.';
    const systemText =
      'You are an expert short-form video writer and creative director. Write detailed, vivid, non-generic scripts with concrete examples and full spoken scene lines. Respond ONLY with a valid JSON object matching the schema.';

    const requestOllamaJson = async (promptBody: string): Promise<{ ok: boolean; status: number; errorDetail: string; text: string }> => {
      // 1) Standard Ollama /api/generate with JSON mode
      let attempt = await this.callOllamaCompletion(baseUrl, '/api/generate', {
        model: modelId,
        prompt: promptBody,
        format: 'json',
        stream: false,
      });

      // 2) Fallback: if HTTP 400/404/422 (e.g. proxy or model rejects `format: 'json'` or prefers /api/chat), retry cleanly
      if (!attempt.ok && [400, 404, 422].includes(attempt.status)) {
        const chatAttempt = await this.callOllamaCompletion(baseUrl, '/api/chat', {
          model: modelId,
          messages: [
            { role: 'system', content: systemText },
            { role: 'user', content: promptBody },
          ],
          format: 'json',
          stream: false,
        });
        if (chatAttempt.ok) {
          attempt = chatAttempt;
        } else if (chatAttempt.status === 400) {
          // 3) Final fallback: /api/chat without `format: 'json'` for models/proxies rejecting format parameter
          attempt = await this.callOllamaCompletion(baseUrl, '/api/chat', {
            model: modelId,
            messages: [
              { role: 'system', content: systemText },
              { role: 'user', content: promptBody },
            ],
            stream: false,
          });
        } else {
          attempt = chatAttempt;
        }
      }
      return attempt;
    };

    let modelId = requestedModel;
    try {
      modelId = await this.resolveAvailableModel(baseUrl, requestedModel);
      const attempt = await requestOllamaJson(promptText);

      if (!attempt.ok) {
        if (attempt.status === 404) {
          throw new ProviderError(
            `Ollama model "${modelId}" was not found on ${baseUrl}${attempt.errorDetail ? ` (${attempt.errorDetail})` : ''}. Pull the model (e.g. ollama pull ${modelId}) or select another model in Settings.`,
            400,
            'UNSUPPORTED_MODEL',
            false,
          );
        }
        throw new ProviderError(
          `Ollama request failed with HTTP ${attempt.status}${attempt.errorDetail ? `: ${attempt.errorDetail}` : '.'}`,
          attempt.status === 429 ? 429 : attempt.status === 400 ? 400 : 502,
          'PROVIDER_ERROR',
          attempt.status >= 500 || attempt.status === 429,
        );
      }

      const parsed = extractJsonFromModelText(attempt.text);
      const baseDraft = validateStructuredDraftPayload(
        parsed,
        'ollama',
        modelId,
        input.sourceMaterial?.url,
        input.durationSeconds,
      );

      // If a local model returned a thin script or too few scenes/details, run one quick enrichment pass
      const durationSec = Math.min(180, Math.max(10, Number(input.durationSeconds) || 35));
      const targetWords = Math.max(70, Math.round(durationSec * 2.6));
      const currentWords = countWords(baseDraft.script);
      const needsExpansion =
        currentWords < Math.max(55, Math.round(targetWords * 0.72)) ||
        baseDraft.suggested_scenes.length < 4 ||
        baseDraft.description.length < 120 ||
        baseDraft.hashtags.length < 4;

      if (needsExpansion) {
        try {
          const expandPrompt = [
            `Expand and enrich this short-form video JSON draft so it is deep, concrete, and full-length for a ${durationSec}-second video (~${targetWords} spoken words).`,
            'Rules:',
            `- Expand "script" to ${Math.round(targetWords * 0.85)}-${Math.round(targetWords * 1.25)} natural spoken words covering: strong hook, context, 3 concrete facts/examples/steps, and clear CTA.`,
            `- Provide ${Math.min(7, Math.max(4, Math.round(durationSec / 7)))} sequential "suggested_scenes" spanning 0-${durationSec}s (e.g. 0-7s, 7-14s, ...), with full spoken sentences in "narration_line" (14-28 words each, NOT short headings) and concrete 2-5 word English "image_search_query" phrases.`,
            '- Write a detailed 3-4 sentence "description" (>= 160 characters), 5-8 "hashtags", 3-5 practical "creative_suggestions", and concrete "claims_to_check".',
            `Preserve exact source URLs only: ${JSON.stringify(baseDraft.cited_source_urls)}`,
            '',
            `Current thin draft JSON:\n${JSON.stringify(baseDraft)}`,
          ].join('\n');

          const expandAttempt = await requestOllamaJson(expandPrompt);
          if (expandAttempt.ok) {
            const expandedParsed = extractJsonFromModelText(expandAttempt.text);
            const enriched = validateStructuredDraftPayload(
              expandedParsed,
              'ollama',
              modelId,
              input.sourceMaterial?.url,
              input.durationSeconds,
            );
            return {
              ...enriched,
              hook: enriched.hook.length >= baseDraft.hook.length ? enriched.hook : baseDraft.hook,
              script: countWords(enriched.script) >= currentWords ? enriched.script : baseDraft.script,
              description: enriched.description.length >= baseDraft.description.length ? enriched.description : baseDraft.description,
              hashtags: enriched.hashtags.length >= baseDraft.hashtags.length ? enriched.hashtags : baseDraft.hashtags,
              suggested_scenes:
                enriched.suggested_scenes.length >= baseDraft.suggested_scenes.length
                  ? enriched.suggested_scenes
                  : baseDraft.suggested_scenes,
              creative_suggestions:
                enriched.creative_suggestions.length >= baseDraft.creative_suggestions.length
                  ? enriched.creative_suggestions
                  : baseDraft.creative_suggestions,
              claims_to_check:
                enriched.claims_to_check.length >= baseDraft.claims_to_check.length
                  ? enriched.claims_to_check
                  : baseDraft.claims_to_check,
              sourced_facts: enriched.sourced_facts.length >= baseDraft.sourced_facts.length ? enriched.sourced_facts : baseDraft.sourced_facts,
              cited_source_urls: Array.from(new Set([...baseDraft.cited_source_urls, ...enriched.cited_source_urls])),
            };
          }
        } catch {
          // Keep valid baseDraft if enrichment fails
        }
      }

      return baseDraft;
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw formatOllamaNetworkError(err, baseUrl);
    }
  }
}

export function createLlmProvider(
  providerName: 'gemini' | 'ollama',
  overrides?: { geminiModel?: string; ollamaUrl?: string; ollamaModel?: string },
): LLMProvider {
  if (providerName === 'ollama') {
    return new OllamaProvider(overrides?.ollamaUrl || config.ollamaUrl, overrides?.ollamaModel || config.ollamaModel);
  }
  return new GeminiProvider(config.geminiApiKey, overrides?.geminiModel || config.geminiModel);
}
