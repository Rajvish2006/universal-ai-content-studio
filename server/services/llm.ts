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
    `Create a structured short-form video production draft for ${input.platform === 'youtube' ? 'YouTube Shorts' : 'Instagram Reels'}.`,
    `Niche: ${input.niche}`,
    `Topic: ${input.topic}`,
    `Language: ${input.language}`,
    `Target audience: ${input.audience || 'General viewers interested in ' + input.niche}`,
    `Target duration: ${input.durationSeconds} seconds`,
    `Tone: ${input.tone || 'Clear and informative'}`,
    `Style: ${input.style || 'Educational'}`,
    input.angle ? `Key angle / viewer question to answer: ${input.angle}` : '',
    input.cta ? `Requested Call-To-Action (CTA): ${input.cta}` : '',
    sourceBlock,
    '',
    'Strict output rules:',
    '- Return valid JSON matching the requested schema.',
    '- Create 4 to 7 suggested_scenes evenly covering the full target duration, each with a punchy narration_line, descriptive visual_cue, a concrete 2-5 word English image_search_query for sourcing a real scene photo (e.g. "smartphone circuit board macro", "cricket stadium floodlights night", "stock chart laptop screen"), and a short visual_motif label.',
    '- Write script as natural spoken voiceover sentences (no stage directions, brackets, or timestamps inside script) so TTS narration flows cleanly.',
    '- Strictly separate sourced_facts (ONLY facts directly supported by the provided source material with its exact source_url) from creative_suggestions (hooks, framing, visuals, pacing ideas).',
    '- List every factual claim or statistic that a creator should independently verify in claims_to_check.',
    '- Include cited_source_urls containing ONLY URLs actually present in the source material (empty array if none were provided). Never invent URLs.',
    '- Do not include internal reasoning or chain-of-thought.',
  ].join('\n');
}

export function validateStructuredDraftPayload(
  raw: unknown,
  provider: 'gemini' | 'ollama',
  model: string,
  allowedSourceUrl?: string,
): StructuredDraftOutput {
  if (!raw || typeof raw !== 'object') {
    throw new ProviderError('Model returned malformed non-object JSON output.', 502, 'MALFORMED_OUTPUT', true);
  }
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  const hook = typeof obj.hook === 'string' ? obj.hook.trim() : '';
  const script = typeof obj.script === 'string' ? obj.script.trim() : '';
  const description = typeof obj.description === 'string' ? obj.description.trim() : '';

  if (!title || !script) {
    throw new ProviderError(
      'Model output missed required "title" or "script" fields.',
      502,
      'INVALID_SCHEMA_OUTPUT',
      true,
    );
  }

  const hashtags = Array.isArray(obj.hashtags)
    ? obj.hashtags
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .slice(0, 20)
        .map((x) => (x.startsWith('#') ? x.trim() : `#${x.trim()}`))
    : [];

  const suggested_scenes: SuggestedScene[] = Array.isArray(obj.suggested_scenes)
    ? obj.suggested_scenes
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .slice(0, 12)
        .map((s) => ({
          timestamp_range: String(s.timestamp_range || '0-5s').slice(0, 40),
          visual_cue: String(s.visual_cue || '').slice(0, 300),
          narration_line: String(s.narration_line || '').slice(0, 500),
          image_search_query: typeof s.image_search_query === 'string' ? s.image_search_query.trim().slice(0, 120) : undefined,
          visual_motif: typeof s.visual_motif === 'string' ? s.visual_motif.trim().slice(0, 60) : undefined,
        }))
    : [];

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

  const creative_suggestions = Array.isArray(obj.creative_suggestions)
    ? obj.creative_suggestions.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 15)
    : [];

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

    const prompt = buildDraftPrompt(input);
    const maxAttempts = 2;
    let lastError: ProviderError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await withTimeout(
          this.client.models.generateContent({
            model: modelId,
            contents: prompt,
            config: {
              systemInstruction:
                'You are a factual, careful short-form video script editor. Output strict JSON only. Do not invent facts or URLs. Never output reasoning steps.',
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
        return validateStructuredDraftPayload(parsed, 'gemini', modelId, input.sourceMaterial?.url);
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

function parseOllamaErrorDetail(rawText: string): string {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // non-JSON body (e.g. Cloudflare / proxy message)
  }
  return trimmed.slice(0, 260);
}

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
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`${baseUrl}/api/tags`, { signal: ctrl.signal });
      if (res.status === 403) {
        throw new ProviderError(
          'Ollama returned HTTP 403 Forbidden. If using Cloudflare Tunnel, restart it with: cloudflared tunnel --url http://localhost:11434 --http-host-header="localhost:11434"',
          403,
          'OLLAMA_FORBIDDEN',
          false,
        );
      }
      if (!res.ok) {
        const detail = parseOllamaErrorDetail(await res.text().catch(() => ''));
        throw new ProviderError(
          `Ollama returned HTTP ${res.status} when listing models${detail ? `: ${detail}` : '.'}`,
          502,
          'PROVIDER_OUTAGE',
          true,
        );
      }
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      return (data.models || [])
        .map((m) => String(m.name || '').trim())
        .filter(Boolean)
        .map((id) => ({ id, displayName: id, provider: 'ollama' as const, tier: 'free' as const }));
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError(
        `Could not connect to Ollama at ${baseUrl}: ${redactSecrets(err)}`,
        503,
        'PROVIDER_OUTAGE',
        true,
      );
    } finally {
      clearTimeout(timer);
    }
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
    try {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify(body),
      });
      if (res.status === 403) {
        throw new ProviderError(
          'Ollama returned HTTP 403 Forbidden. If using Cloudflare Tunnel, restart it with: cloudflared tunnel --url http://localhost:11434 --http-host-header="localhost:11434"',
          403,
          'OLLAMA_FORBIDDEN',
          false,
        );
      }
      const rawText = await res.text().catch(() => '');
      if (!res.ok) {
        return { ok: false, status: res.status, errorDetail: parseOllamaErrorDetail(rawText), text: '' };
      }
      let jsonBody: { response?: string; message?: { content?: string }; error?: string } = {};
      try {
        jsonBody = JSON.parse(rawText) as typeof jsonBody;
      } catch {
        return { ok: false, status: 502, errorDetail: 'Ollama returned invalid JSON wrapper.', text: '' };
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
      'You are a factual short-form video script editor. Respond ONLY with a valid JSON object matching the schema. Do not include markdown fences or extra commentary.';

    try {
      const modelId = await this.resolveAvailableModel(baseUrl, requestedModel);

      // 1) Standard Ollama /api/generate with JSON mode
      let attempt = await this.callOllamaCompletion(baseUrl, '/api/generate', {
        model: modelId,
        prompt: promptText,
        format: 'json',
        stream: false,
      });

      // 2) Fallback: if HTTP 400/404/422 (e.g. proxy or model rejects `format: 'json'` or prefers /api/chat), retry cleanly
      if (!attempt.ok && [400, 404, 422].includes(attempt.status)) {
        const chatAttempt = await this.callOllamaCompletion(baseUrl, '/api/chat', {
          model: modelId,
          messages: [
            { role: 'system', content: systemText },
            { role: 'user', content: promptText },
          ],
          format: 'json',
          stream: false,
        });
        if (chatAttempt.ok) {
          attempt = chatAttempt;
        } else if (chatAttempt.status === 400) {
          // 3) Final fallback: /api/chat without `format: 'json'` for models/proxies rejecting format parameter
          const plainChatAttempt = await this.callOllamaCompletion(baseUrl, '/api/chat', {
            model: modelId,
            messages: [
              { role: 'system', content: systemText },
              { role: 'user', content: promptText },
            ],
            stream: false,
          });
          if (plainChatAttempt.ok) {
            attempt = plainChatAttempt;
          } else {
            attempt = plainChatAttempt;
          }
        } else {
          attempt = chatAttempt;
        }
      }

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
      return validateStructuredDraftPayload(parsed, 'ollama', modelId, input.sourceMaterial?.url);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError(`Ollama failure: ${redactSecrets(err)}`, 503, 'PROVIDER_OUTAGE', true);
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
