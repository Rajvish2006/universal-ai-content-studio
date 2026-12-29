import { GoogleGenAI, Type } from '@google/genai';
import { config, redactSecrets, validateOllamaUrl } from '../config.ts';
import { normalizeRoutingMode, type RoutingMode } from '../routingMode.ts';
import {
  assertGeminiModelAllowed,
  assertGeminiQuotaAvailable,
  buildCentralGeminiFallbackChain,
  classifyGeminiApiError,
  createGeminiRequestId,
  extractGeminiUsageMetadata,
  FREE_TIER_GEMINI_MODELS,
  GeminiGatewayError,
  getDefaultGeminiModel,
  isDeprecatedGeminiModel as gatewayIsDeprecatedGeminiModel,
  isGeminiFreeTierOnly,
  isPaidOnlyGeminiModel as gatewayIsPaidOnlyGeminiModel,
  PAID_ONLY_GEMINI_MODELS as GATEWAY_PAID_ONLY_GEMINI_MODELS,
  recordGeminiUsage,
  withGeminiRetry,
} from './geminiGateway.ts';

export interface DraftGenerationInput {
  platform: 'youtube' | 'instagram';
  formatMode?: 'shorts' | 'long_form' | 'storyteller';
  niche: string;
  topic: string;
  language: string;
  audience: string;
  durationSeconds: number;
  tone: string;
  style: string;
  cta?: string;
  angle?: string;
  trainedSystemContext?: string;
  ragContext?: string;
  sourceMaterial?: {
    title?: string;
    url?: string;
    publisher?: string;
    publishedAt?: string | null;
    summary?: string;
    verified?: boolean;
  } | null;
}

export const VALID_SCENE_EMOTIONS = [
  'confident',
  'excited',
  'curious',
  'serious',
  'surprised',
  'warm',
  'urgent',
] as const;
export type SceneEmotion = (typeof VALID_SCENE_EMOTIONS)[number];

export const VALID_CHARACTER_ACTIONS = [
  'explaining',
  'pointing_board',
  'thinking',
  'celebrating',
  'warning_hand',
  'presenting_data',
  'thumbs_up',
] as const;
export type CharacterAction = (typeof VALID_CHARACTER_ACTIONS)[number];

export interface SuggestedScene {
  timestamp_range: string;
  visual_cue: string;
  narration_line: string;
  image_search_query?: string;
  visual_motif?: string;
  visual_mode?: 'photo' | 'character';
  key_term?: string;
  term_explanation?: string;
  relevant_example?: string;
  emotion?: SceneEmotion;
  action?: CharacterAction;
  voice_style?: string;
}

export interface SourcedFact {
  fact: string;
  source_url: string;
}

export interface LongFormChapter {
  chapter_number: number;
  title: string;
  timestamp_range: string;
  summary: string;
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
  chapters?: LongFormChapter[];
  thumbnail_title?: string;
  intro_hook?: string;
  outro_cta?: string;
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

export const FREE_TIER_GEMINI_FALLBACK_MODELS = FREE_TIER_GEMINI_MODELS;

export const PAID_ONLY_GEMINI_MODELS = GATEWAY_PAID_ONLY_GEMINI_MODELS;

export function isPaidOnlyGeminiModel(modelId: string): boolean {
  return gatewayIsPaidOnlyGeminiModel(modelId);
}

export function isDeprecatedGeminiModel(modelId: string): boolean {
  return gatewayIsDeprecatedGeminiModel(modelId);
}

export function buildGeminiFallbackChain(primaryModel: string, freeTierOnly = true): string[] {
  return buildCentralGeminiFallbackChain(primaryModel, freeTierOnly);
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
  const formatMode = input.formatMode || 'shorts';
  const maxAllowedDur = formatMode === 'long_form' || formatMode === 'storyteller' ? 2400 : 180;
  const durationSec = Math.min(maxAllowedDur, Math.max(10, Number(input.durationSeconds) || (formatMode === 'long_form' ? 480 : 35)));
  const targetWords = Math.max(70, Math.round(durationSec * 2.5));
  const minWords = Math.max(55, Math.round(targetWords * 0.85));
  const maxWords = Math.round(targetWords * 1.25);
  const sceneCount = formatMode === 'long_form'
    ? Math.min(18, Math.max(8, Math.round(durationSec / 45)))
    : Math.min(8, Math.max(4, Math.round(durationSec / 7)));
  const isHinglish = /hinglish/i.test(input.language || '');

  const sourceBlock = input.sourceMaterial
    ? [
        'SOURCE MATERIAL (stay strictly grounded in these verified facts & preserve exact source URL; list unverified claims in claims_to_check):',
        `- Title: ${input.sourceMaterial.title || 'N/A'}`,
        `- URL: ${input.sourceMaterial.url || 'N/A'}`,
        `- Publisher: ${input.sourceMaterial.publisher || 'Unknown'}`,
        `- Published At: ${input.sourceMaterial.publishedAt || 'Unknown'}`,
        `- Verified Source Status: ${input.sourceMaterial.verified ? 'Verified RSS/publisher entry' : 'Unverified or partial metadata'}`,
        `- Summary: ${input.sourceMaterial.summary || 'None provided'}`,
      ].join('\n')
    : 'SOURCE MATERIAL: None provided. Stick strictly to accurate real-world concepts about the topic and list factual statements in claims_to_check.';

  return [
    `Create a sharply focused, accurate, ready-to-produce ${formatMode === 'long_form' ? 'long-form 16:9 YouTube video' : formatMode === 'storyteller' ? 'episodic storyteller video' : input.platform === 'youtube' ? 'YouTube Shorts' : 'Instagram Reels'} production package.`,
    `Niche: ${input.niche}`,
    `EXACT TOPIC TO COVER: ${input.topic}`,
    `Language: ${input.language}${isHinglish ? ' (Use natural conversational Roman-script Hinglish blending Hindi & clear English tech/finance/story terms — e.g. "Aaj hum samjhenge ki...", readable in captions)' : ''}`,
    `Target audience: ${input.audience || 'General viewers interested in ' + input.niche}`,
    `Target duration: ${durationSec} seconds (aim for ${minWords}-${maxWords} spoken words total)`,
    `Tone: ${input.tone || 'Clear and informative'}`,
    `Style: ${input.style || 'Educational'}`,
    input.angle ? `Key angle / viewer question to answer: ${input.angle}` : '',
    input.cta ? `Requested Call-To-Action (CTA): ${input.cta}` : '',
    input.trainedSystemContext ? `\n${input.trainedSystemContext}\n` : '',
    input.ragContext ? `\nCHANNEL MEMORY & PAST PERFORMANCE CONTEXT (use these proven lessons):\n${input.ragContext}\n` : '',
    sourceBlock,
    '',
    'Strict topic-relevance & quality rules:',
    '- Return valid JSON matching the requested schema.',
    `- EVERY sentence in title, hook, script, description, and suggested_scenes MUST directly explain "${input.topic}" (do NOT drift into unrelated clichés, generic self-help filler, or vague buzzwords).`,
    '- "hook": 1-2 curiosity-driven spoken sentences (12-25 words) naming the core subject immediately. Plain spoken text only (no markdown **bold**, no hashtags, no brackets).',
    `- "script": Write a complete, detailed spoken voiceover (${minWords}-${maxWords} words) formatted as natural plain spoken sentences (NO markdown **bold** or *italics*, NO stage directions, NO brackets, NO timestamps, NO bullet points). Cover 4 clear narrative beats: (1) Attention-grabbing hook about "${input.topic}", (2) Why it matters right now with concrete stakes, (3) 3 specific facts, terms, mechanisms, or real-world examples about "${input.topic}", and (4) Punchy takeaway + clear CTA.`,
    '- "description": Write a helpful 3-4 sentence social caption (>= 160 characters) summarizing takeaways from the video and asking a viewer question.',
    '- "hashtags": Provide 5 to 8 relevant topic + niche hashtags.',
    `- "suggested_scenes": Provide ${sceneCount} sequential scenes spanning 0-${durationSec}s cleanly (e.g. "0-7s", "7-14s", ... — NEVER repeat "0-5s" on every scene). Each scene MUST have:`,
    `    * "timestamp_range": sequential non-overlapping time slice covering 0-${durationSec}s`,
    '    * "narration_line": the ACTUAL full plain-spoken sentence(s) from the script for that scene (14-28 words — NO markdown, NO brackets, NEVER a 2-word heading)',
    '    * "visual_cue": concrete physical scene, real object, person, tool, location, or UI directly illustrating that narration line',
    '    * "visual_mode": choose "photo" ONLY when a specific real-world photograph matches the exact scene subject (hardware, tool, landmark, real object). Choose "character" whenever explaining a term, rule, definition, mistake, percentage, step, comparison, or real-world example so our animated character teaches it cleanly instead of showing a weak or unrelated image.',
    '    * "image_search_query": 2-4 concrete photographable English nouns describing a REAL stock photo for that exact scene (e.g. "solar panel technician roof", "tokyo train station night", "espresso machine barista"). NEVER use abstract/generic words like "concept", "future", "innovation", "success", "modern", "abstract", "wallpaper", "background", or "blue".',
    '    * "visual_motif": concise 1-3 word motif label matching the concrete subject',
    '    * "key_term": crisp 2-5 word term, rule, or concept highlighted in this scene (e.g. "Compound Interest", "30-Day Rule", "Edge Caching")',
    '    * "term_explanation": plain-English 1-sentence explanation (8-18 words, no markdown) of what that term means or why it matters',
    '    * "relevant_example": concrete relatable real-world example with specific numbers, everyday scenario, or before/after contrast (8-20 words, no markdown)',
    '    * "emotion": vocal & facial mood for this scene — one of: "confident", "excited", "curious", "serious", "surprised", "warm", "urgent"',
    '    * "action": dynamic presenter pose — one of: "explaining", "pointing_board", "thinking", "celebrating", "warning_hand", "presenting_data", "thumbs_up"',
    '    * "voice_style": short TTS vocal delivery direction matching the scene emotion (e.g. "Enthusiastic high-energy hook", "Calm analytical documentary pace", "Urgent warning tone")',
    '- "sourced_facts": ONLY facts directly grounded in the provided source material with its exact source_url (empty array if no source material).',
    '- "creative_suggestions": Provide 3 to 5 specific visual, pacing, caption emphasis, or retention suggestions tailored to this exact topic.',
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

const ABSTRACT_QUERY_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'about', 'what', 'when',
  'how', 'why', 'who', 'where', 'will', 'have', 'just', 'more', 'most', 'very', 'here', 'there',
  'concept', 'concepts', 'abstract', 'background', 'backgrounds', 'wallpaper', 'modern',
  'future', 'futuristic', 'innovation', 'innovative', 'success', 'successful', 'growth',
  'solution', 'solutions', 'scene', 'visual', 'show', 'card', 'clip', 'video', 'short',
  'shorts', 'reel', 'reels', 'blue', 'dark', 'gradient', 'photo', 'image', 'picture',
]);

function sanitizeSceneSearchQuery(
  rawQuery: string | undefined,
  visualCue: string,
  narrationLine: string,
  fallbackTopic: string,
): string {
  const tokenize = (txt: string) =>
    String(txt || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !ABSTRACT_QUERY_WORDS.has(w));

  const primary = Array.from(new Set(tokenize(rawQuery || ''))).slice(0, 4);
  if (primary.length >= 2) return primary.join(' ');

  const topicWords = tokenize(fallbackTopic).slice(0, 2);
  const merged = Array.from(new Set([...topicWords, ...primary, ...tokenize(visualCue), ...tokenize(narrationLine)])).slice(0, 4);
  return merged.join(' ') || 'documentary closeup photo';
}

function stripMarkdownAndStageFormatting(text: string): string {
  return String(text || '')
    .replace(/\[[^\]]{1,80}\]/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|[.,!?;:]|$)/g, '$1$2')
    .replace(/^\s*(?:[-*•]+|\d+[.)])\s+/gm, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isExplanatoryConceptScene(narrationLine: string, visualCue: string): boolean {
  const combined = `${narrationLine} ${visualCue}`.toLowerCase();
  return /\b(example|for instance|rule|formula|percent|step \d|first|second|third|mistake|avoid|means|definition|difference between|instead of|vs\.?|versus|compare|subscribe|follow|comment)\b|%|\$\d+/.test(
    combined,
  );
}

function inferSceneEmotionAndAction(
  narrationLine: string,
  visualCue: string,
  idx: number,
  totalScenes: number,
): { emotion: SceneEmotion; action: CharacterAction; voice_style: string } {
  const combined = `${narrationLine} ${visualCue}`.toLowerCase();
  if (/\b(mistake|avoid|warning|never|danger|risk|stop|alert|costly|lose|trap)\b/.test(combined)) {
    return { emotion: 'urgent', action: 'warning_hand', voice_style: 'Alert, urgent warning delivery' };
  }
  if (/\b(why|how|question|wonder|secret|curious|what if)\b|\?/.test(combined)) {
    return { emotion: 'curious', action: 'thinking', voice_style: 'Inquisitive, thoughtful storytelling tone' };
  }
  if (/\b(shocking|unbelievable|surprise|wow|actually|truth is|crazy|dramatic)\b/.test(combined)) {
    return { emotion: 'surprised', action: 'pointing_board', voice_style: 'Expressive, surprised revelation' };
  }
  if (idx === 0 || /\b(win|breakthrough|amazing|fast|skyrocket|boost|grow)\b/.test(combined)) {
    return { emotion: 'excited', action: idx === 0 ? 'pointing_board' : 'celebrating', voice_style: 'Energetic, engaging opening pace' };
  }
  if (idx === totalScenes - 1 || /\b(subscribe|follow|comment|share|try this|thank|summary|recap)\b/.test(combined)) {
    return { emotion: 'warm', action: 'thumbs_up', voice_style: 'Warm, encouraging closing tone' };
  }
  if (/\b(percent|number|data|stat|step \d|formula|rule|chart|compare)\b|%|\$\d+/.test(combined)) {
    return { emotion: 'serious', action: 'presenting_data', voice_style: 'Clear, authoritative analytical delivery' };
  }
  return {
    emotion: idx % 2 === 0 ? 'confident' : 'warm',
    action: idx % 2 === 0 ? 'explaining' : 'pointing_board',
    voice_style: 'Clear, expressive conversational presenter',
  };
}

function normalizeSceneEmotion(raw: unknown, fallback: SceneEmotion): SceneEmotion {
  const clean = String(raw || '').trim().toLowerCase() as SceneEmotion;
  return VALID_SCENE_EMOTIONS.includes(clean) ? clean : fallback;
}

function normalizeCharacterAction(raw: unknown, fallback: CharacterAction): CharacterAction {
  const clean = String(raw || '').trim().toLowerCase() as CharacterAction;
  return VALID_CHARACTER_ACTIONS.includes(clean) ? clean : fallback;
}

export function validateStructuredDraftPayload(
  raw: unknown,
  provider: 'gemini' | 'ollama',
  model: string,
  allowedSourceUrl?: string,
  targetDurationSeconds = 35,
  topicContext = '',
  formatMode: 'shorts' | 'long_form' | 'storyteller' = targetDurationSeconds > 180 ? 'long_form' : 'shorts',
): StructuredDraftOutput {
  if (!raw || typeof raw !== 'object') {
    throw new ProviderError('Model returned malformed non-object JSON output.', 502, 'MALFORMED_OUTPUT', true);
  }
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === 'string' ? stripMarkdownAndStageFormatting(obj.title) : '';
  const hook = typeof obj.hook === 'string' ? stripMarkdownAndStageFormatting(obj.hook) : '';
  const script = typeof obj.script === 'string' ? stripMarkdownAndStageFormatting(obj.script) : '';
  let description = typeof obj.description === 'string' ? obj.description.trim() : '';

  if (!title || !script) {
    throw new ProviderError(
      'Model output missed required "title" or "script" fields.',
      502,
      'INVALID_SCHEMA_OUTPUT',
      true,
    );
  }

  const isExtendedFormat = formatMode === 'long_form' || formatMode === 'storyteller' || targetDurationSeconds > 180;
  const maxDur = isExtendedFormat ? 2400 : 180;
  const maxScenes = isExtendedFormat ? 24 : 12;
  const durationSec = Math.min(maxDur, Math.max(10, Number(targetDurationSeconds) || (isExtendedFormat ? 480 : 35)));
  const anchorTopic = (topicContext || title).trim();

  const hashtags = Array.isArray(obj.hashtags)
    ? obj.hashtags
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .slice(0, 20)
        .map((x) => (x.startsWith('#') ? x.trim() : `#${x.trim()}`))
    : [];

  const rawSceneObjs = Array.isArray(obj.suggested_scenes)
    ? obj.suggested_scenes
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .slice(0, maxScenes)
    : [];

  let suggested_scenes: SuggestedScene[] = rawSceneObjs.map((s, idx) => {
    const visual_cue = stripMarkdownAndStageFormatting(String(s.visual_cue || '')).slice(0, 320);
    const narration_line = stripMarkdownAndStageFormatting(String(s.narration_line || '')).slice(0, 1200);
    const rawQuery = typeof s.image_search_query === 'string' ? s.image_search_query.trim().slice(0, 120) : undefined;
    const rawMode = String(s.visual_mode || '').trim().toLowerCase();
    const key_term =
      typeof s.key_term === 'string' && s.key_term.trim()
        ? stripMarkdownAndStageFormatting(s.key_term).slice(0, 60)
        : undefined;
    const term_explanation =
      typeof s.term_explanation === 'string' && s.term_explanation.trim()
        ? stripMarkdownAndStageFormatting(s.term_explanation).slice(0, 180)
        : undefined;
    const relevant_example =
      typeof s.relevant_example === 'string' && s.relevant_example.trim()
        ? stripMarkdownAndStageFormatting(s.relevant_example).slice(0, 200)
        : undefined;
    const visual_mode: 'photo' | 'character' | undefined =
      rawMode === 'character'
        ? 'character'
        : rawMode === 'photo'
          ? 'photo'
          : key_term || relevant_example || isExplanatoryConceptScene(narration_line, visual_cue)
            ? 'character'
            : undefined;
    const inferredMood = inferSceneEmotionAndAction(narration_line, visual_cue, idx, Math.max(1, rawSceneObjs.length));
    const emotion = normalizeSceneEmotion(s.emotion, inferredMood.emotion);
    const action = normalizeCharacterAction(s.action, inferredMood.action);
    const voice_style =
      typeof s.voice_style === 'string' && s.voice_style.trim()
        ? stripMarkdownAndStageFormatting(s.voice_style).slice(0, 80)
        : inferredMood.voice_style;
    return {
      timestamp_range: String(s.timestamp_range || '').slice(0, 40),
      visual_cue,
      narration_line,
      image_search_query: sanitizeSceneSearchQuery(rawQuery, visual_cue, narration_line, anchorTopic),
      visual_motif: typeof s.visual_motif === 'string' ? s.visual_motif.trim().slice(0, 60) : undefined,
      visual_mode,
      key_term,
      term_explanation,
      relevant_example,
      emotion,
      action,
      voice_style,
    };
  });

  // Synthesize sequential scenes if model omitted suggested_scenes completely
  if (suggested_scenes.length === 0 && script) {
    const defaultCount = isExtendedFormat
      ? Math.min(18, Math.max(8, Math.round(durationSec / 45)))
      : Math.min(6, Math.max(4, Math.round(durationSec / 8)));
    const lines = splitScriptIntoSceneLines([hook, script].filter(Boolean).join(' '), defaultCount).filter(Boolean);
    suggested_scenes = lines.map((line, idx) => {
      const startSec = Math.round((idx * durationSec) / lines.length);
      const endSec = Math.max(startSec + 1, Math.round(((idx + 1) * durationSec) / lines.length));
      const cue =
        idx === 0
          ? `Close-up photo introducing ${anchorTopic.slice(0, 60)}`
          : `Character breaking down ${anchorTopic.slice(0, 45)} with a practical example`;
      const isConcept = idx === lines.length - 1 || isExplanatoryConceptScene(line, cue);
      const mood = inferSceneEmotionAndAction(line, cue, idx, lines.length);
      return {
        timestamp_range: `${startSec}-${endSec}s`,
        visual_cue: cue,
        narration_line: line.slice(0, 1200),
        image_search_query: sanitizeSceneSearchQuery(undefined, cue, line, anchorTopic),
        visual_mode: isConcept ? 'character' : 'photo',
        key_term: anchorTopic.slice(0, 48),
        term_explanation: line.slice(0, 150),
        emotion: mood.emotion,
        action: mood.action,
        voice_style: mood.voice_style,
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
    description = [hook, script].filter(Boolean).join(' ').slice(0, 2000);
  }

  const claims_to_check = Array.isArray(obj.claims_to_check)
    ? obj.claims_to_check.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 40)
    : [];

  const rawCited = Array.isArray(obj.cited_source_urls)
    ? obj.cited_source_urls.filter((x): x is string => typeof x === 'string' && /^https?:\/\//i.test(x.trim()))
    : [];
  const citedSet = new Set<string>(rawCited.map((u) => u.trim()));
  if (allowedSourceUrl && /^https?:\/\//i.test(allowedSourceUrl)) {
    citedSet.add(allowedSourceUrl);
  }

  return {
    title: title.slice(0, 300),
    hook: hook.slice(0, 1000),
    script: script.slice(0, 200000),
    description: description.slice(0, 20000),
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
  private client: Pick<GoogleGenAI, 'models'> | null;
  private defaultModel: string;

  constructor(
    apiKey: string = config.geminiApiKey,
    defaultModel: string = config.geminiModel,
    clientOverride?: Pick<GoogleGenAI, 'models'>,
  ) {
    this.defaultModel = defaultModel.trim();
    if (clientOverride) {
      this.client = clientOverride;
    } else {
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
    const enforceFreeTier = isGeminiFreeTierOnly(options?.freeTierOnly);
    try {
      const { result: pager } = await withGeminiRetry(
        'list_models',
        () => this.client!.models.list(),
        { timeoutMs: 15000, maxRetries: 1 },
      );
      const models: AvailableModelInfo[] = [];
      for await (const m of pager) {
        const actions = Array.isArray(m.supportedActions) ? m.supportedActions : [];
        if (actions.length === 0 || actions.includes('generateContent')) {
          const cleanId = String(m.name || '').replace(/^models\//, '');
          if (cleanId) {
            if (isDeprecatedGeminiModel(cleanId)) continue;
            const tier: 'free' | 'paid' = isPaidOnlyGeminiModel(cleanId) ? 'paid' : 'free';
            if (enforceFreeTier && tier === 'paid') continue;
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

  private async requestStructuredJsonOnModel(
    targetModel: string,
    promptText: string,
    input: DraftGenerationInput,
    meta?: { freeTierOnly?: boolean; requestId?: string; countedRequest?: boolean; operation?: string },
  ): Promise<StructuredDraftOutput> {
    const enforceFreeTier = isGeminiFreeTierOnly(meta?.freeTierOnly);
    assertGeminiModelAllowed(targetModel, { freeTierOnly: enforceFreeTier });
    assertGeminiQuotaAvailable();

    const isLongFormat =
      input.formatMode === 'long_form' || input.formatMode === 'storyteller' || (Number(input.durationSeconds) || 0) > 180;
    const requestTimeoutMs = isLongFormat ? Math.max(95000, config.geminiTimeoutMs) : config.geminiTimeoutMs;
    const reqId = meta?.requestId || createGeminiRequestId('draft');

    try {
      const { result: draft, latencyMs } = await withGeminiRetry(
        meta?.operation || 'generate_draft',
        async () => {
          const response = await this.client!.models.generateContent({
            model: targetModel,
            contents: promptText,
            config: {
              systemInstruction:
                'You are an expert video writer, researcher, and visual director. Stay strictly faithful to the requested topic, write clean plain-spoken scripts without markdown symbols or stage brackets, include concrete real-world examples and clear term explanations, assign per-scene emotion/action/voice_style for character animation & vocal delivery, and only mark visual_mode="photo" when a real photograph fits naturally (use visual_mode="character" with key_term, term_explanation, and relevant_example for concept/rule/example explanations). Output strict JSON only.',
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
                        visual_mode: { type: Type.STRING },
                        key_term: { type: Type.STRING },
                        term_explanation: { type: Type.STRING },
                        relevant_example: { type: Type.STRING },
                        emotion: { type: Type.STRING },
                        action: { type: Type.STRING },
                        voice_style: { type: Type.STRING },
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
          });

          const text = (response.text ?? '').trim();
          if (!text) {
            throw new ProviderError('Gemini returned an empty response body.', 502, 'EMPTY_OUTPUT', true);
          }
          let parsed: unknown;
          try {
            parsed = extractJsonFromModelText(text);
          } catch {
            throw new ProviderError('Gemini returned malformed JSON output.', 502, 'MALFORMED_OUTPUT', true);
          }
          const validated = validateStructuredDraftPayload(
            parsed,
            'gemini',
            targetModel,
            input.sourceMaterial?.url,
            input.durationSeconds,
            input.topic,
            input.formatMode,
          );
          return { validated, usage: extractGeminiUsageMetadata(response) };
        },
        {
          model: targetModel,
          timeoutMs: requestTimeoutMs,
        },
      );

      recordGeminiUsage({
        model: targetModel,
        operation: meta?.operation || 'generate_draft',
        requestId: reqId,
        countedRequest: meta?.countedRequest,
        inputTokens: draft.usage.inputTokens,
        outputTokens: draft.usage.outputTokens,
        latencyMs,
        status: 'ok',
        metadata: { format_mode: input.formatMode || 'shorts', platform: input.platform },
      });
      return draft.validated;
    } catch (err) {
      const classified = err instanceof ProviderError ? err : this.classifyGeminiError(err, targetModel);
      if (classified.code === 'RATE_LIMITED') {
        recordGeminiUsage({
          model: targetModel,
          operation: meta?.operation || 'generate_draft',
          requestId: reqId,
          countedRequest: false,
          status: 'rate_limited',
          metadata: { code: classified.code },
        });
      }
      throw classified;
    }
  }

  async generateDraft(
    input: DraftGenerationInput,
    modelOverride?: string,
    options?: { freeTierOnly?: boolean; requestId?: string },
  ): Promise<StructuredDraftOutput> {
    if (!this.client) {
      throw new ProviderError(
        'Gemini provider selected, but GEMINI_API_KEY is not configured in server secrets.',
        503,
        'MISSING_GEMINI_KEY',
        false,
      );
    }
    const primaryModelId = (modelOverride || this.defaultModel || '').trim().replace(/^models\//, '');
    if (!primaryModelId) {
      throw new ProviderError(
        'GEMINI_MODEL is not configured. Set GEMINI_MODEL in environment variables or choose a free-tier model from /api/ai/models.',
        422,
        'MISSING_GEMINI_MODEL',
        false,
      );
    }
    const freeTierOnly = isGeminiFreeTierOnly(options?.freeTierOnly);
    assertGeminiModelAllowed(primaryModelId, { freeTierOnly });
    assertGeminiQuotaAvailable();

    // Build ordered free-tier fallback chain starting with requested primary model
    const fallbackChain = buildGeminiFallbackChain(primaryModelId, freeTierOnly);
    const candidateModels = fallbackChain.includes(primaryModelId)
      ? fallbackChain
      : [primaryModelId, ...fallbackChain];

    const requestId = options?.requestId || createGeminiRequestId('draft');
    const initialPrompt = buildDraftPrompt(input);
    let baseDraft: StructuredDraftOutput | null = null;
    let activeModelId = candidateModels[0];
    let lastError: ProviderError | null = null;

    for (const candidateModel of candidateModels) {
      if (freeTierOnly && isPaidOnlyGeminiModel(candidateModel)) continue;
      try {
        baseDraft = await this.requestStructuredJsonOnModel(candidateModel, initialPrompt, input, {
          freeTierOnly,
          requestId,
          countedRequest: true,
          operation: 'generate_draft',
        });
        activeModelId = candidateModel;
        break;
      } catch (err) {
        const classified = err instanceof ProviderError ? err : this.classifyGeminiError(err, candidateModel);
        lastError = classified;
        if (
          classified.code === 'INVALID_API_KEY' ||
          classified.code === 'MISSING_GEMINI_KEY' ||
          classified.code === 'PAID_MODEL_BLOCKED' ||
          classified.code === 'DAILY_QUOTA_EXCEEDED' ||
          classified.code === 'DEPRECATED_MODEL_BLOCKED'
        ) {
          throw classified;
        }
        // Automatic fallback to next valid free-tier model on 404/429/5xx/timeout/malformed/schema errors
      }
    }

    if (!baseDraft) {
      throw lastError || new ProviderError('Gemini draft generation failed across available models.', 502, 'PROVIDER_ERROR', false);
    }

    const isLongFormat =
      input.formatMode === 'long_form' || input.formatMode === 'storyteller' || (Number(input.durationSeconds) || 0) > 180;
    const maxAllowed = isLongFormat ? 2400 : 180;
    const durationSec = Math.min(maxAllowed, Math.max(10, Number(input.durationSeconds) || (isLongFormat ? 420 : 35)));
    const targetWords = Math.min(3800, Math.max(70, Math.round(durationSec * 2.3)));
    const currentWords = countWords(baseDraft.script);
    const minScenesRequired = isLongFormat ? Math.min(10, Math.max(6, Math.round(durationSec / 60))) : 4;
    const targetScenesCount = isLongFormat ? Math.min(18, Math.max(8, Math.round(durationSec / 40))) : Math.min(7, Math.max(4, Math.round(durationSec / 7)));
    const needsExpansion =
      currentWords < Math.max(55, Math.round(targetWords * 0.65)) ||
      baseDraft.suggested_scenes.length < minScenesRequired ||
      baseDraft.description.length < 120 ||
      baseDraft.hashtags.length < 4;

    if (needsExpansion) {
      try {
        const expandPrompt = [
          `Expand and enrich this ${isLongFormat ? 'long-form' : 'short-form'} video JSON draft so it stays strictly on topic ("${input.topic}") and is full-length for a ${durationSec}-second video (~${targetWords} spoken words).`,
          'Rules:',
          `- Expand "script" to ${Math.round(targetWords * 0.8)}-${Math.round(targetWords * 1.2)} natural spoken words covering: strong hook, why it matters, deep structured facts/examples/steps about "${input.topic}", and clear CTA.`,
          `- Provide ${targetScenesCount} sequential "suggested_scenes" spanning 0-${durationSec}s, with full spoken sentences in "narration_line", per-scene "emotion", "action", "voice_style", specific real-world "visual_cue", and concrete 2-4 word English "image_search_query" photo terms.`,
          '- Write a detailed 3-4 sentence "description" (>= 160 characters), 5-8 relevant "hashtags", 3-5 practical "creative_suggestions", and concrete "claims_to_check".',
          `Preserve exact source URLs only: ${JSON.stringify(baseDraft.cited_source_urls)}`,
          '',
          `Current thin draft JSON:\n${JSON.stringify(baseDraft)}`,
        ].join('\n');

        const enriched = await this.requestStructuredJsonOnModel(activeModelId, expandPrompt, input, {
          freeTierOnly,
          requestId,
          countedRequest: false,
          operation: 'generate_draft_expand',
        });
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
        // Preserve valid baseDraft if enrichment fails
      }
    }

    return baseDraft;
  }

  private classifyGeminiError(err: unknown, modelId: string): ProviderError {
    if (err instanceof GeminiGatewayError) {
      return new ProviderError(err.message, err.status, err.code, err.retryable);
    }
    const classified = classifyGeminiApiError(err, modelId);
    return new ProviderError(classified.message, classified.status, classified.code, classified.retryable);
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
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ ok: boolean; status: number; errorDetail: string; text: string }> {
    const ctrl = new AbortController();
    const timeoutMs = Math.max(15000, Math.min(300000, Number(options?.timeoutMs) || 180000));
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const onExternalAbort = () => ctrl.abort();
    if (options?.signal) {
      if (options.signal.aborted) ctrl.abort();
      else options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const payload = {
      ...body,
      options: {
        temperature: 0.7,
        num_predict: 4096,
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
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (options?.signal?.aborted || (err as { name?: string })?.name === 'AbortError') {
        if (options?.signal?.aborted) {
          throw Object.assign(new Error('Generation stopped by user.'), { name: 'AbortError', status: 499 });
        }
      }
      throw formatOllamaNetworkError(err, baseUrl);
    } finally {
      clearTimeout(timer);
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  async generateJson(
    systemText: string,
    promptText: string,
    modelOverride?: string,
    signal?: AbortSignal,
  ): Promise<{ data: Record<string, unknown>; model: string }> {
    const baseUrl = this.getValidatedBaseUrl();
    const requestedModel = (modelOverride || this.defaultModel || 'llama3.2').trim();
    const modelId = await this.resolveAvailableModel(baseUrl, requestedModel);

    let attempt = await this.callOllamaCompletion(
      baseUrl,
      '/api/chat',
      {
        model: modelId,
        messages: [
          { role: 'system', content: systemText },
          { role: 'user', content: promptText },
        ],
        format: 'json',
        stream: false,
      },
      { timeoutMs: 180000, signal },
    );
    if (!attempt.ok && [400, 404, 422].includes(attempt.status)) {
      attempt = await this.callOllamaCompletion(
        baseUrl,
        '/api/chat',
        {
          model: modelId,
          messages: [
            { role: 'system', content: systemText },
            { role: 'user', content: promptText },
          ],
          stream: false,
        },
        { timeoutMs: 180000, signal },
      );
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
        input.topic,
        input.formatMode,
      );

      // If a local model returned a thin script or too few scenes/details, run one quick enrichment pass
      const isLongFormat =
        input.formatMode === 'long_form' || input.formatMode === 'storyteller' || (Number(input.durationSeconds) || 0) > 180;
      const maxAllowed = isLongFormat ? 2400 : 180;
      const durationSec = Math.min(maxAllowed, Math.max(10, Number(input.durationSeconds) || (isLongFormat ? 420 : 35)));
      const targetWords = Math.min(3600, Math.max(70, Math.round(durationSec * 2.3)));
      const currentWords = countWords(baseDraft.script);
      const minScenesRequired = isLongFormat ? Math.min(10, Math.max(6, Math.round(durationSec / 60))) : 4;
      const targetScenesCount = isLongFormat ? Math.min(18, Math.max(8, Math.round(durationSec / 40))) : Math.min(7, Math.max(4, Math.round(durationSec / 7)));
      const needsExpansion =
        currentWords < Math.max(55, Math.round(targetWords * 0.65)) ||
        baseDraft.suggested_scenes.length < minScenesRequired ||
        baseDraft.description.length < 120 ||
        baseDraft.hashtags.length < 4;

      if (needsExpansion) {
        try {
          const expandPrompt = [
            `Expand and enrich this ${isLongFormat ? 'long-form' : 'short-form'} video JSON draft so it stays strictly on topic ("${input.topic}") and is full-length for a ${durationSec}-second video (~${targetWords} spoken words).`,
            'Rules:',
            `- Expand "script" to ${Math.round(targetWords * 0.8)}-${Math.round(targetWords * 1.2)} natural spoken words covering: strong hook, context, deep concrete facts/examples/steps about "${input.topic}", and clear CTA.`,
            `- Provide ${targetScenesCount} sequential "suggested_scenes" spanning 0-${durationSec}s with full spoken sentences in "narration_line", per-scene "emotion", "action", "voice_style", and concrete 2-4 word English "image_search_query" photo terms.`,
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
              input.topic,
              input.formatMode,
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

/**
 * Generates a structured draft using the primary provider/model (with Gemini free-tier model fallback built in),
 * and automatically fails over to the secondary configured provider if the primary is down or unreachable.
 */
export async function generateDraftWithProviderFallback(params: {
  input: DraftGenerationInput;
  primaryProvider: 'gemini' | 'ollama';
  routingMode?: RoutingMode | string;
  allowCloudFallback?: boolean;
  allowLocalFallback?: boolean;
  geminiModel?: string;
  ollamaUrl?: string;
  ollamaModel?: string;
  modelOverride?: string;
  freeTierOnly?: boolean;
}): Promise<StructuredDraftOutput & { fallback_from?: string }> {
  const freeTierOnly = params.freeTierOnly ?? true;
  const effectiveRoutingMode = normalizeRoutingMode(
    params.routingMode,
    params.primaryProvider === 'ollama' ? 'ollama_preferred' : 'intelligent',
  );
  const resolvedPrimary: 'gemini' | 'ollama' =
    effectiveRoutingMode === 'ollama_only' || effectiveRoutingMode === 'ollama_preferred'
      ? 'ollama'
      : effectiveRoutingMode === 'gemini_only'
        ? 'gemini'
        : params.primaryProvider;

  const effectiveGeminiModel = (params.geminiModel || getDefaultGeminiModel()).trim();
  const effectiveOllamaUrl = (params.ollamaUrl || config.ollamaUrl || '').trim();
  const effectiveOllamaModel = (params.ollamaModel || config.ollamaModel || 'llama3.2').trim();

  // In free-tier mode, sanitize stale paid/deprecated model overrides to the safe free-tier default
  // rather than permanently failing automation jobs.
  let safeModelOverride = params.modelOverride;
  if (resolvedPrimary === 'gemini' && safeModelOverride) {
    const cleanOverride = safeModelOverride.trim().replace(/^models\//, '');
    if (isDeprecatedGeminiModel(cleanOverride) || (freeTierOnly && isPaidOnlyGeminiModel(cleanOverride))) {
      safeModelOverride = effectiveGeminiModel;
    }
  }

  if (resolvedPrimary === 'ollama' && !config.enableLegacyOllama) {
    if (effectiveRoutingMode === 'ollama_only') {
      throw new ProviderError(
        'Local Ollama runtime is disabled in this environment. Switch routing mode to Gemini Cloud Only or Intelligent.',
        503,
        'LEGACY_OLLAMA_DISABLED',
        false,
      );
    }
  }

  const actualPrimary: 'gemini' | 'ollama' =
    resolvedPrimary === 'ollama' && !config.enableLegacyOllama && config.geminiApiKey
      ? 'gemini'
      : resolvedPrimary;

  const primary = createLlmProvider(actualPrimary, {
    geminiModel: effectiveGeminiModel,
    ollamaUrl: effectiveOllamaUrl,
    ollamaModel: effectiveOllamaModel,
  });

  try {
    return await primary.generateDraft(params.input, actualPrimary === 'gemini' ? safeModelOverride : params.modelOverride, { freeTierOnly });
  } catch (primaryErr) {
    const classified = primaryErr instanceof ProviderError ? primaryErr : null;
    if (
      classified?.code === 'PAID_MODEL_BLOCKED' ||
      classified?.code === 'DAILY_QUOTA_EXCEEDED' ||
      classified?.code === 'DEPRECATED_MODEL_BLOCKED'
    ) {
      throw primaryErr;
    }

    // Strict single-provider modes NEVER silently cross over to another provider.
    if (effectiveRoutingMode === 'ollama_only' || effectiveRoutingMode === 'gemini_only') {
      throw primaryErr;
    }

    const alternateProvider: 'gemini' | 'ollama' = actualPrimary === 'gemini' ? 'ollama' : 'gemini';
    const canTryOllama =
      alternateProvider === 'ollama' &&
      config.enableLegacyOllama &&
      params.allowLocalFallback !== false &&
      Boolean(effectiveOllamaUrl && effectiveOllamaModel);
    const canTryGemini =
      alternateProvider === 'gemini' &&
      params.allowCloudFallback !== false &&
      Boolean(config.geminiApiKey);

    if (!canTryOllama && !canTryGemini) {
      throw primaryErr;
    }

    try {
      const backup = createLlmProvider(alternateProvider, {
        geminiModel: effectiveGeminiModel,
        ollamaUrl: effectiveOllamaUrl,
        ollamaModel: effectiveOllamaModel,
      });
      const result = await backup.generateDraft(params.input, undefined, { freeTierOnly });
      return {
        ...result,
        fallback_from: `${actualPrimary}:${safeModelOverride || (actualPrimary === 'gemini' ? effectiveGeminiModel : effectiveOllamaModel)}`,
      };
    } catch {
      throw primaryErr;
    }
  }
}

export interface ScriptScoreResult {
  score: number;
  breakdown: {
    planRelevance: number;
    hookQuality: number;
    scriptDepth: number;
    sceneCompleteness: number;
  };
  reasons: string[];
}

export function scoreScriptCandidate(
  draft: StructuredDraftOutput,
  context: {
    topic: string;
    niche?: string;
    contentKind?: string;
    contentBrief?: string;
    durationSeconds?: number;
  },
): ScriptScoreResult {
  const reasons: string[] = [];
  const durationSec = Math.min(2400, Math.max(10, Number(context.durationSeconds) || 35));
  const targetWords = Math.min(3800, Math.max(60, Math.round(durationSec * 2.3)));
  const minWords = Math.max(40, Math.round(targetWords * 0.65));
  const maxWords = Math.round(targetWords * 1.5);

  const planText = `${context.topic} ${context.niche || ''} ${context.contentKind || ''} ${context.contentBrief || ''}`.toLowerCase();
  const planKeywords = Array.from(
    new Set(
      planText
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !ABSTRACT_QUERY_WORDS.has(w)),
    ),
  );
  const draftCombined = `${draft.title} ${draft.hook} ${draft.script}`.toLowerCase();

  // 1. Plan & topic relevance (0..30)
  let planRelevance = 10;
  const matchedKeywords = planKeywords.filter((k) => draftCombined.includes(k));
  const matchRatio = planKeywords.length > 0 ? matchedKeywords.length / Math.min(planKeywords.length, 6) : 1;
  planRelevance = Math.min(30, Math.round(8 + matchRatio * 22));
  if (matchedKeywords.length >= 2) {
    reasons.push('Strong topic & plan alignment');
  } else {
    reasons.push('Weak keyword match to channel plan');
  }

  // Penalize generic AI filler phrases
  const fillerHits = (draftCombined.match(/\b(in today'?s fast[- ]paced world|buckle up|unlock your potential|game changer|let'?s dive in|stay tuned for more)\b/gi) || []).length;
  if (fillerHits > 0) {
    planRelevance = Math.max(0, planRelevance - fillerHits * 5);
    reasons.push('Penalized generic filler clichés');
  }

  // 2. Hook punchiness (0..20)
  const hookWords = countWords(draft.hook);
  let hookQuality = 0;
  if (hookWords >= 8 && hookWords <= 28) {
    hookQuality = 18;
    if (/\d|\?|mistake|rule|why|how|secret|stop|avoid/i.test(draft.hook)) {
      hookQuality = 20;
    }
    reasons.push('Sharp spoken hook');
  } else if (hookWords >= 4) {
    hookQuality = 10;
  } else {
    reasons.push('Missing or weak hook');
  }

  // 3. Spoken script depth & pacing (0..25)
  const scriptWords = countWords(draft.script);
  const sentences = draft.script.split(/[.!?।]+/).map((s) => s.trim()).filter((s) => countWords(s) >= 4);
  let scriptDepth = 0;
  if (scriptWords >= minWords && scriptWords <= maxWords) {
    scriptDepth += 15;
    reasons.push(`Ideal length (${scriptWords} words)`);
  } else if (scriptWords >= Math.round(minWords * 0.6)) {
    scriptDepth += 8;
  } else {
    reasons.push(`Script too brief (${scriptWords} words)`);
  }
  if (sentences.length >= 4) scriptDepth += 5;
  if (/\d+|example|for instance|percent|step|instead|rule/i.test(draft.script)) {
    scriptDepth += 5;
    reasons.push('Includes concrete numbers/examples');
  }
  scriptDepth = Math.min(25, scriptDepth);

  // 4. Scene & teaching richness (0..25)
  const scenes = Array.isArray(draft.suggested_scenes) ? draft.suggested_scenes : [];
  let sceneCompleteness = 0;
  if (scenes.length >= 4) sceneCompleteness += 8;
  else if (scenes.length >= 2) sceneCompleteness += 4;

  const avgSceneWords =
    scenes.length > 0 ? scenes.reduce((acc, s) => acc + countWords(s.narration_line), 0) / scenes.length : 0;
  if (avgSceneWords >= 10) sceneCompleteness += 6;
  else if (avgSceneWords >= 5) sceneCompleteness += 3;

  const hasTeachingDetails = scenes.some((s) => Boolean(s.key_term && (s.term_explanation || s.relevant_example)));
  if (hasTeachingDetails) {
    sceneCompleteness += 6;
    reasons.push('Clear key terms & examples for explainer scenes');
  }

  const concreteQueries = scenes.filter((s) => {
    const q = String(s.image_search_query || '').trim();
    return countWords(q) >= 2 && !/\b(concept|abstract|wallpaper|background)\b/i.test(q);
  }).length;
  if (scenes.length > 0 && concreteQueries >= Math.ceil(scenes.length * 0.5)) {
    sceneCompleteness += 5;
  }
  sceneCompleteness = Math.min(25, sceneCompleteness);

  const score = Math.min(100, Math.max(0, planRelevance + hookQuality + scriptDepth + sceneCompleteness));
  return {
    score,
    breakdown: {
      planRelevance,
      hookQuality,
      scriptDepth,
      sceneCompleteness,
    },
    reasons: reasons.slice(0, 5),
  };
}

export function selectBestScriptCandidate<
  T extends {
    draft: StructuredDraftOutput;
    topic: string;
    trendScore?: number;
  },
>(
  candidates: T[],
  context: {
    niche?: string;
    contentKind?: string;
    contentBrief?: string;
    durationSeconds?: number;
  },
): {
  winner: T;
  winnerScore: ScriptScoreResult;
  rejected: Array<{ topic: string; title: string; score: number; reasons: string[] }>;
} {
  if (candidates.length === 0) {
    throw new Error('Cannot select best script from zero candidates.');
  }
  const scored = candidates.map((item) => {
    const scriptRes = scoreScriptCandidate(item.draft, {
      topic: item.topic,
      niche: context.niche,
      contentKind: context.contentKind,
      contentBrief: context.contentBrief,
      durationSeconds: context.durationSeconds,
    });
    const combinedScore = Math.min(
      100,
      Math.round(scriptRes.score * 0.85 + Math.min(100, Math.max(0, item.trendScore ?? 70)) * 0.15),
    );
    return {
      item,
      scriptRes: { ...scriptRes, score: combinedScore },
    };
  });

  scored.sort((a, b) => b.scriptRes.score - a.scriptRes.score);
  const top = scored[0];
  return {
    winner: top.item,
    winnerScore: top.scriptRes,
    rejected: scored.slice(1).map((r) => ({
      topic: r.item.topic,
      title: r.item.draft.title,
      score: r.scriptRes.score,
      reasons: r.scriptRes.reasons,
    })),
  };
}

export type AiTaskKind =
  | 'research'
  | 'topic_analysis'
  | 'content_planning'
  | 'complex_scripts'
  | 'metadata'
  | 'strategic_analysis'
  | 'script_rewriting'
  | 'content_adaptation'
  | 'local_generation'
  | 'feedback_analysis'
  | 'rag_retrieval';

const GEMINI_PREFERRED_TASKS = new Set<AiTaskKind>([
  'research',
  'topic_analysis',
  'content_planning',
  'complex_scripts',
  'metadata',
  'strategic_analysis',
]);

export interface RoutedAiJsonResult {
  data: Record<string, unknown>;
  provider: 'gemini' | 'ollama';
  model: string;
  routingMode: RoutingMode;
  latencyMs: number;
  fallbackFrom?: string;
}

export async function routeAiJsonTask(params: {
  taskKind: AiTaskKind;
  systemText: string;
  promptText: string;
  routingMode?: RoutingMode | string;
  geminiModel?: string;
  ollamaUrl?: string;
  ollamaModel?: string;
  allowCloudFallback?: boolean;
  allowLocalFallback?: boolean;
  freeTierOnly?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<RoutedAiJsonResult> {
  const mode = normalizeRoutingMode(params.routingMode, 'intelligent');
  const preferGemini = GEMINI_PREFERRED_TASKS.has(params.taskKind);

  let primary: 'gemini' | 'ollama';
  let allowFallback = true;
  if (mode === 'gemini_only') {
    primary = 'gemini';
    allowFallback = false;
  } else if (mode === 'ollama_only') {
    primary = 'ollama';
    allowFallback = false;
  } else if (mode === 'ollama_preferred') {
    primary = 'ollama';
    allowFallback = params.allowCloudFallback !== false;
  } else {
    primary = preferGemini ? 'gemini' : 'ollama';
    allowFallback = primary === 'gemini' ? params.allowLocalFallback !== false : params.allowCloudFallback !== false;
  }
  const secondary: 'gemini' | 'ollama' = primary === 'gemini' ? 'ollama' : 'gemini';
  const effectiveTimeoutMs = Math.max(5000, Math.min(240000, Number(params.timeoutMs) || 120000));

  const runOnGemini = async (): Promise<RoutedAiJsonResult> => {
    if (!config.geminiApiKey) {
      throw new ProviderError('GEMINI_API_KEY is not configured.', 503, 'MISSING_GEMINI_KEY', false);
    }
    const enforceFreeTier = isGeminiFreeTierOnly(params.freeTierOnly);
    assertGeminiQuotaAvailable();
    const ai = new GoogleGenAI({
      apiKey: config.geminiApiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    const chain = buildGeminiFallbackChain(
      params.geminiModel || getDefaultGeminiModel(),
      enforceFreeTier,
    );
    const reqId = createGeminiRequestId(`task_${params.taskKind}`);
    let lastErr: unknown = null;
    for (const modelId of chain) {
      if (params.signal?.aborted) {
        throw Object.assign(new Error('Generation stopped by user.'), { name: 'AbortError', status: 499 });
      }
      try {
        assertGeminiModelAllowed(modelId, { freeTierOnly: enforceFreeTier });
        const { result: res, latencyMs } = await withGeminiRetry(
          `json_task:${params.taskKind}`,
          () =>
            ai.models.generateContent({
              model: modelId,
              contents: `${params.systemText}\n\n${params.promptText}\n\nReturn ONLY a valid JSON object.`,
              config: {
                responseMimeType: 'application/json',
                ...(params.signal ? { abortSignal: params.signal } : {}),
              },
            }),
          {
            model: modelId,
            timeoutMs: effectiveTimeoutMs,
            signal: params.signal,
          },
        );
        const parsed = extractJsonFromModelText(res.text || '');
        if (!parsed || typeof parsed !== 'object') {
          throw new ProviderError('Gemini returned non-object JSON.', 502, 'MALFORMED_OUTPUT', true);
        }
        const usage = extractGeminiUsageMetadata(res);
        recordGeminiUsage({
          model: modelId,
          operation: `json_task:${params.taskKind}`,
          requestId: reqId,
          countedRequest: true,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          latencyMs,
          status: 'ok',
        });
        return {
          data: parsed as Record<string, unknown>,
          provider: 'gemini',
          model: modelId,
          routingMode: mode,
          latencyMs,
        };
      } catch (err) {
        if (params.signal?.aborted || (err as { name?: string })?.name === 'AbortError') {
          throw err;
        }
        if (err instanceof GeminiGatewayError) {
          if (
            err.code === 'INVALID_API_KEY' ||
            err.code === 'PAID_MODEL_BLOCKED' ||
            err.code === 'DAILY_QUOTA_EXCEEDED' ||
            err.code === 'DEPRECATED_MODEL_BLOCKED'
          ) {
            throw new ProviderError(err.message, err.status, err.code, err.retryable);
          }
        }
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new ProviderError('Gemini task failed.', 502, 'PROVIDER_ERROR', true);
  };

  const runOnOllama = async (): Promise<RoutedAiJsonResult> => {
    if (!config.enableLegacyOllama) {
      throw new ProviderError(
        'Local Ollama runtime is disabled in this environment. Use Gemini Cloud mode instead.',
        503,
        'LEGACY_OLLAMA_DISABLED',
        false,
      );
    }
    const url = (params.ollamaUrl || config.ollamaUrl || '').trim();
    const model = (params.ollamaModel || config.ollamaModel || 'qwen3:8b').trim();
    const provider = new OllamaProvider(url, model);
    const started = Date.now();
    const res = await withTimeout(
      provider.generateJson(params.systemText, params.promptText, model, params.signal),
      effectiveTimeoutMs,
      `Ollama task timed out using model "${model}".`,
    );
    return {
      data: res.data,
      provider: 'ollama',
      model: res.model,
      routingMode: mode,
      latencyMs: Math.max(1, Date.now() - started),
    };
  };

  try {
    return primary === 'gemini' ? await runOnGemini() : await runOnOllama();
  } catch (primaryErr) {
    if (params.signal?.aborted || (primaryErr as { name?: string })?.name === 'AbortError') {
      throw primaryErr;
    }
    const pCode = (primaryErr as { code?: string })?.code;
    if (pCode === 'PAID_MODEL_BLOCKED' || pCode === 'DAILY_QUOTA_EXCEEDED' || pCode === 'DEPRECATED_MODEL_BLOCKED') {
      throw primaryErr;
    }
    if (!allowFallback) {
      throw primaryErr;
    }
    if (secondary === 'gemini' && params.allowCloudFallback === false) {
      throw primaryErr;
    }
    if (secondary === 'ollama' && (!config.enableLegacyOllama || params.allowLocalFallback === false)) {
      throw primaryErr;
    }
    try {
      const alt = secondary === 'gemini' ? await runOnGemini() : await runOnOllama();
      return {
        ...alt,
        fallbackFrom: primary,
      };
    } catch {
      throw primaryErr;
    }
  }
}

export async function generateLongFormVideoDraft(params: {
  input: DraftGenerationInput;
  primaryProvider: 'gemini' | 'ollama';
  routingMode?: RoutingMode | string;
  geminiModel?: string;
  ollamaUrl?: string;
  ollamaModel?: string;
  allowCloudFallback?: boolean;
  allowLocalFallback?: boolean;
  timeoutMs?: number;
  freeTierOnly?: boolean;
}): Promise<StructuredDraftOutput & { chapters: LongFormChapter[]; thumbnail_title: string; intro_hook: string; outro_cta: string }> {
  const durationSec = Math.min(7200, Math.max(180, Number(params.input.durationSeconds) || 480));
  const chapterCount = Math.min(20, Math.max(4, Math.round(durationSec / 90)));
  const effectiveRoutingMode =
    params.routingMode || (params.primaryProvider === 'ollama' ? 'ollama_preferred' : 'intelligent');
  const routed = await routeAiJsonTask({
    taskKind: 'complex_scripts',
    routingMode: effectiveRoutingMode,
    systemText:
      'You are an executive YouTube long-form scriptwriter and showrunner. Return ONLY valid JSON with keys: title, thumbnail_title, intro_hook, hook, script, description, hashtags, chapters, suggested_scenes, outro_cta, creative_suggestions, claims_to_check.',
    promptText: [
      buildDraftPrompt({ ...params.input, formatMode: 'long_form', durationSeconds: durationSec }),
      '',
      `LONG-FORM REQUIREMENTS (${Math.round(durationSec / 60)} min YouTube video, 16:9):`,
      `- Include "thumbnail_title": punchy 3-5 word clickable thumbnail headline.`,
      `- Include "intro_hook": 2-sentence cold open teaser setting stakes.`,
      `- Include "outro_cta": memorable closing summary + next video tease.`,
      `- Include "chapters": ${chapterCount} structured chapters with fields: chapter_number, title, timestamp_range, summary.`,
      `- Include ${Math.min(32, Math.max(8, chapterCount * 2))} detailed "suggested_scenes" distributed smoothly across 0-${durationSec}s with key_term, term_explanation, relevant_example, and narration_line.`,
    ].join('\n'),
    geminiModel: params.geminiModel,
    ollamaUrl: params.ollamaUrl,
    ollamaModel: params.ollamaModel,
    allowCloudFallback: params.allowCloudFallback,
    allowLocalFallback: params.allowLocalFallback,
    timeoutMs: params.timeoutMs,
    freeTierOnly: params.freeTierOnly,
  });

  const validated = validateStructuredDraftPayload(
    routed.data,
    routed.provider,
    routed.model,
    params.input.sourceMaterial?.url,
    durationSec,
    params.input.topic,
    'long_form',
  );
  const rawChapters = Array.isArray(routed.data.chapters) ? routed.data.chapters : [];
  const chapters: LongFormChapter[] =
    rawChapters.length > 0
      ? rawChapters.map((c, idx) => {
          const obj = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
          return {
            chapter_number: Number(obj.chapter_number) || idx + 1,
            title: String(obj.title || `Chapter ${idx + 1}`).trim(),
            timestamp_range: String(obj.timestamp_range || '').trim(),
            summary: String(obj.summary || '').trim(),
          };
        })
      : validated.suggested_scenes.slice(0, chapterCount).map((sc, idx) => ({
          chapter_number: idx + 1,
          title: sc.key_term || sc.visual_motif || `Chapter ${idx + 1}`,
          timestamp_range: sc.timestamp_range,
          summary: sc.term_explanation || sc.narration_line.slice(0, 120),
        }));

  const thumbnail_title = String(routed.data.thumbnail_title || validated.title.slice(0, 42)).trim();
  const intro_hook = String(routed.data.intro_hook || validated.hook).trim();
  const outro_cta = String(routed.data.outro_cta || params.input.cta || 'Subscribe for part two.').trim();

  return {
    ...validated,
    chapters,
    thumbnail_title,
    intro_hook,
    outro_cta,
  };
}

export interface StorytellerCharacter {
  name: string;
  role: string;
  voice_profile: string;
  personality: string;
}

export interface StorytellerEpisodePackage {
  draft: StructuredDraftOutput;
  episode_number: number;
  series_title: string;
  recap_summary: string;
  continuity_notes: string;
  next_episode_hook: string;
  future_episode_ideas: string[];
  characters: StorytellerCharacter[];
}

export async function generateStorytellerEpisodeDraft(params: {
  seriesTitle: string;
  episodeNumber: number;
  premise: string;
  language: string;
  formatMode?: 'shorts' | 'long_form';
  durationSeconds?: number;
  characters: StorytellerCharacter[];
  previousEpisodes: Array<{ episode_number: number; title: string; recap_summary: string; continuity_notes: string }>;
  niche: string;
  audience: string;
  geminiModel?: string;
  ollamaUrl?: string;
  ollamaModel?: string;
  freeTierOnly?: boolean;
}): Promise<StorytellerEpisodePackage> {
  const durationSec = Math.max(30, Number(params.durationSeconds) || (params.formatMode === 'long_form' ? 420 : 55));
  const priorBlock = params.previousEpisodes.length > 0
    ? params.previousEpisodes
        .map(
          (ep) =>
            `Episode ${ep.episode_number} ("${ep.title}"): Recap=${ep.recap_summary} | Continuity=${ep.continuity_notes}`,
        )
        .join('\n')
    : 'This is Episode 1 (series premiere). Establish memorable characters and the central conflict.';

  const charBlock = params.characters.length > 0
    ? params.characters.map((c) => `- ${c.name} (${c.role}, voice=${c.voice_profile}): ${c.personality}`).join('\n')
    : 'Introduce 2-3 recurring named characters with distinct voice cues.';

  const routed = await routeAiJsonTask({
    taskKind: 'complex_scripts',
    systemText:
      'You are an episodic narrative series creator maintaining strict character and plot continuity. Return ONLY valid JSON.',
    promptText: [
      `Series Title: ${params.seriesTitle}`,
      `Episode Number: ${params.episodeNumber}`,
      `Series Premise / Arc: ${params.premise}`,
      `Language: ${params.language}`,
      `Target Duration: ${durationSec}s`,
      `Persistent Characters:\n${charBlock}`,
      `Previous Episodes Memory:\n${priorBlock}`,
      '',
      'Return JSON with keys: title, hook, script, description, hashtags, suggested_scenes, creative_suggestions, claims_to_check, recap_summary (concise 1-2 sentence recap to anchor future episodes), continuity_notes (facts/props/relationships to keep consistent), next_episode_hook (cliffhanger or teaser), future_episode_ideas (3 short follow-up episode pitches), characters (updated list of {name, role, voice_profile, personality}).',
      buildDraftPrompt({
        platform: 'youtube',
        formatMode: 'storyteller',
        niche: params.niche,
        topic: `${params.seriesTitle} Episode ${params.episodeNumber}: ${params.premise}`,
        language: params.language,
        audience: params.audience,
        durationSeconds: durationSec,
        tone: 'Cinematic narrative',
        style: 'Episodic Storyteller',
      }),
    ].join('\n'),
    geminiModel: params.geminiModel,
    ollamaUrl: params.ollamaUrl,
    ollamaModel: params.ollamaModel,
    freeTierOnly: params.freeTierOnly,
  });

  const validated = validateStructuredDraftPayload(
    routed.data,
    routed.provider,
    routed.model,
    undefined,
    durationSec,
    params.premise,
  );

  const rawChars = Array.isArray(routed.data.characters) ? routed.data.characters : params.characters;
  const characters: StorytellerCharacter[] = rawChars
    .map((c) => {
      const obj = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
      return {
        name: String(obj.name || '').trim(),
        role: String(obj.role || 'Narrator').trim(),
        voice_profile: String(obj.voice_profile || 'Kore').trim(),
        personality: String(obj.personality || '').trim(),
      };
    })
    .filter((c) => Boolean(c.name));

  return {
    draft: validated,
    episode_number: params.episodeNumber,
    series_title: params.seriesTitle,
    recap_summary: String(routed.data.recap_summary || validated.description).trim().slice(0, 600),
    continuity_notes: String(routed.data.continuity_notes || '').trim().slice(0, 800),
    next_episode_hook: String(routed.data.next_episode_hook || '').trim().slice(0, 400),
    future_episode_ideas: Array.isArray(routed.data.future_episode_ideas)
      ? routed.data.future_episode_ideas.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 5)
      : [],
    characters: characters.length > 0 ? characters : params.characters,
  };
}


