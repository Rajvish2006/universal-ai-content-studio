import { Type } from '@google/genai';
import type Database from 'better-sqlite3';
import { config, redactSecrets, validateOllamaUrl } from '../config.ts';
import {
  buildGeminiFallbackChain,
  extractJsonFromModelText,
  isPaidOnlyGeminiModel,
  ProviderError,
} from './llm.ts';
import {
  assertGeminiModelAllowed,
  assertGeminiQuotaAvailable,
  createGeminiRequestId,
  extractGeminiUsageMetadata,
  GeminiGatewayError,
  getDefaultGeminiModel,
  getGeminiClient,
  isGeminiFreeTierOnly,
  recordGeminiUsage,
  withGeminiRetry,
} from './geminiGateway.ts';

export interface CharacterDesignConfig {
  characterName: string;
  roleTitle: string;
  avatarStyle: 'mentor' | 'analyst' | 'storyteller' | 'creator';
  skinTone: string;
  hairColor: string;
  hairStyle: 'short' | 'wavy' | 'bun' | 'spiky' | 'hijab';
  outfitColor: string;
  accentColor: string;
  bgColor: string;
  accessories: 'none' | 'glasses' | 'headset' | 'collar_mic';
  expression: 'friendly' | 'excited' | 'focused';
  presenterMode: 'auto' | 'character_only' | 'photo_first';
}

export interface AiTrainingExample {
  user_prompt: string;
  ideal_output: string;
}

export interface AiTrainingProfile {
  id: number;
  owner_uid: string;
  name: string;
  target_type: 'character_and_script' | 'character_design' | 'writing_style' | 'channel_persona';
  base_provider: 'gemini' | 'ollama';
  base_model: string;
  system_instructions: string;
  style_rules: string;
  sample_examples: AiTrainingExample[];
  character_design: CharacterDesignConfig;
  ollama_custom_model: string;
  last_trained_at: string | null;
  created_at: string;
  updated_at: string;
}

export const DEFAULT_CHARACTER_DESIGN: CharacterDesignConfig = {
  characterName: 'Alex',
  roleTitle: 'Explainer Host',
  avatarStyle: 'mentor',
  skinTone: '#f1c27d',
  hairColor: '#1e293b',
  hairStyle: 'short',
  outfitColor: '#1d4ed8',
  accentColor: '#38bdf8',
  bgColor: '#0f172a',
  accessories: 'glasses',
  expression: 'friendly',
  presenterMode: 'auto',
};

export const CHARACTER_PRESETS: Array<{ id: string; label: string; design: CharacterDesignConfig }> = [
  {
    id: 'alex_mentor',
    label: 'Alex · Tech & AI Mentor',
    design: { ...DEFAULT_CHARACTER_DESIGN },
  },
  {
    id: 'maya_analyst',
    label: 'Maya · Finance & Business Analyst',
    design: {
      characterName: 'Maya',
      roleTitle: 'Market Analyst',
      avatarStyle: 'analyst',
      skinTone: '#d99b66',
      hairColor: '#271c19',
      hairStyle: 'bun',
      outfitColor: '#065f46',
      accentColor: '#34d399',
      bgColor: '#071c18',
      accessories: 'glasses',
      expression: 'focused',
      presenterMode: 'auto',
    },
  },
  {
    id: 'dev_storyteller',
    label: 'Dev · Bold Fact Storyteller',
    design: {
      characterName: 'Dev',
      roleTitle: 'Story Host',
      avatarStyle: 'storyteller',
      skinTone: '#b87644',
      hairColor: '#0f172a',
      hairStyle: 'spiky',
      outfitColor: '#9a3412',
      accentColor: '#fb923c',
      bgColor: '#1a0f0a',
      accessories: 'collar_mic',
      expression: 'excited',
      presenterMode: 'auto',
    },
  },
  {
    id: 'zara_educator',
    label: 'Zara · Clear Everyday Guide',
    design: {
      characterName: 'Zara',
      roleTitle: 'Creator Guide',
      avatarStyle: 'creator',
      skinTone: '#e8b48a',
      hairColor: '#312e81',
      hairStyle: 'wavy',
      outfitColor: '#4338ca',
      accentColor: '#60a5fa',
      bgColor: '#0f172a',
      accessories: 'none',
      expression: 'friendly',
      presenterMode: 'auto',
    },
  },
];

function sanitizeHexColor(input: unknown, fallback: string): string {
  const s = String(input || '').trim();
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : fallback;
}

export function parseCharacterDesign(raw: unknown, fallbackName = 'Alex'): CharacterDesignConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const avatarStyle = (['mentor', 'analyst', 'storyteller', 'creator'].includes(String(obj.avatarStyle))
    ? String(obj.avatarStyle)
    : DEFAULT_CHARACTER_DESIGN.avatarStyle) as CharacterDesignConfig['avatarStyle'];
  const hairStyle = (['short', 'wavy', 'bun', 'spiky', 'hijab'].includes(String(obj.hairStyle))
    ? String(obj.hairStyle)
    : DEFAULT_CHARACTER_DESIGN.hairStyle) as CharacterDesignConfig['hairStyle'];
  const accessories = (['none', 'glasses', 'headset', 'collar_mic'].includes(String(obj.accessories))
    ? String(obj.accessories)
    : DEFAULT_CHARACTER_DESIGN.accessories) as CharacterDesignConfig['accessories'];
  const expression = (['friendly', 'excited', 'focused'].includes(String(obj.expression))
    ? String(obj.expression)
    : DEFAULT_CHARACTER_DESIGN.expression) as CharacterDesignConfig['expression'];
  const presenterMode = (['auto', 'character_only', 'photo_first'].includes(String(obj.presenterMode))
    ? String(obj.presenterMode)
    : DEFAULT_CHARACTER_DESIGN.presenterMode) as CharacterDesignConfig['presenterMode'];

  return {
    characterName: String(obj.characterName || fallbackName || 'Alex').trim().slice(0, 40) || 'Alex',
    roleTitle: String(obj.roleTitle || 'Explainer Host').trim().slice(0, 48) || 'Explainer Host',
    avatarStyle,
    skinTone: sanitizeHexColor(obj.skinTone, DEFAULT_CHARACTER_DESIGN.skinTone),
    hairColor: sanitizeHexColor(obj.hairColor, DEFAULT_CHARACTER_DESIGN.hairColor),
    hairStyle,
    outfitColor: sanitizeHexColor(obj.outfitColor, DEFAULT_CHARACTER_DESIGN.outfitColor),
    accentColor: sanitizeHexColor(obj.accentColor, DEFAULT_CHARACTER_DESIGN.accentColor),
    bgColor: sanitizeHexColor(obj.bgColor, DEFAULT_CHARACTER_DESIGN.bgColor),
    accessories,
    expression,
    presenterMode,
  };
}

export function parseTrainingExamples(raw: unknown): AiTrainingExample[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const rec = item as Record<string, unknown>;
      const user_prompt = String(rec.user_prompt || '').trim().slice(0, 600);
      const ideal_output = String(rec.ideal_output || '').trim().slice(0, 1800);
      if (!user_prompt && !ideal_output) return null;
      return { user_prompt, ideal_output };
    })
    .filter((x): x is AiTrainingExample => Boolean(x))
    .slice(0, 8);
}

export function parseTrainingProfileRow(row: Record<string, unknown>): AiTrainingProfile {
  let rawExamples: unknown = [];
  let rawChar: unknown = {};
  try {
    rawExamples = JSON.parse(String(row.sample_examples_json || '[]'));
  } catch {
    rawExamples = [];
  }
  try {
    rawChar = JSON.parse(String(row.character_design_json || '{}'));
  } catch {
    rawChar = {};
  }
  const targetType = (['character_and_script', 'character_design', 'writing_style', 'channel_persona'].includes(
    String(row.target_type),
  )
    ? String(row.target_type)
    : 'character_and_script') as AiTrainingProfile['target_type'];

  return {
    id: Number(row.id),
    owner_uid: String(row.owner_uid || ''),
    name: String(row.name || 'Trained Profile'),
    target_type: targetType,
    base_provider: row.base_provider === 'ollama' ? 'ollama' : 'gemini',
    base_model: String(row.base_model || ''),
    system_instructions: String(row.system_instructions || ''),
    style_rules: String(row.style_rules || ''),
    sample_examples: parseTrainingExamples(rawExamples),
    character_design: parseCharacterDesign(rawChar, String(row.name || 'Alex')),
    ollama_custom_model: String(row.ollama_custom_model || ''),
    last_trained_at: row.last_trained_at ? String(row.last_trained_at) : null,
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || ''),
  };
}

export function getTrainingProfileById(
  db: Database.Database,
  ownerUid: string,
  profileId?: number | null,
): AiTrainingProfile | null {
  if (!profileId || !Number.isFinite(Number(profileId))) return null;
  const row = db
    .prepare('SELECT * FROM ai_training_profiles WHERE id = ? AND owner_uid = ?')
    .get(Number(profileId), ownerUid) as Record<string, unknown> | undefined;
  return row ? parseTrainingProfileRow(row) : null;
}

export function resolveEffectiveTrainingProfile(
  db: Database.Database,
  ownerUid: string,
  options?: { explicitProfileId?: number | null; channelId?: number | null; contentId?: number | null },
): AiTrainingProfile | null {
  const candidates: Array<number | null | undefined> = [options?.explicitProfileId];
  if (options?.contentId) {
    const cRow = db
      .prepare('SELECT training_profile_id FROM content_projects WHERE id = ? AND owner_uid = ?')
      .get(options.contentId, ownerUid) as { training_profile_id?: number | null } | undefined;
    candidates.push(cRow?.training_profile_id);
  }
  if (options?.channelId) {
    const chRow = db
      .prepare('SELECT training_profile_id FROM channels WHERE id = ? AND owner_uid = ?')
      .get(options.channelId, ownerUid) as { training_profile_id?: number | null } | undefined;
    candidates.push(chRow?.training_profile_id);
  }
  const sRow = db
    .prepare('SELECT active_training_profile_id FROM user_settings WHERE owner_uid = ?')
    .get(ownerUid) as { active_training_profile_id?: number | null } | undefined;
  candidates.push(sRow?.active_training_profile_id);

  for (const cid of candidates) {
    const resolved = getTrainingProfileById(db, ownerUid, cid);
    if (resolved) return resolved;
  }
  return null;
}

export function buildTrainedPromptBlock(profile: AiTrainingProfile | null | undefined): string {
  if (!profile) return '';
  const parts: string[] = [
    `CUSTOM TRAINED AI PROFILE ("${profile.name}" · Presenter Character: ${profile.character_design.characterName}, ${profile.character_design.roleTitle}):`,
  ];
  if (profile.system_instructions.trim()) {
    parts.push(`- Core Persona & Training Instructions: ${profile.system_instructions.trim()}`);
  }
  if (profile.style_rules.trim()) {
    parts.push(`- Style, Hook & Character Explanation Rules: ${profile.style_rules.trim()}`);
  }
  if (profile.character_design.presenterMode === 'character_only') {
    parts.push(
      `- Visual Mode Directive: The animated presenter character "${profile.character_design.characterName}" presents every scene cleanly. Set "visual_mode": "character" on scenes so the character explains all details directly on screen.`,
    );
  } else {
    parts.push(
      `- Visual Mode Mix: Use "visual_mode": "photo" when a real photograph strengthens a concrete scene, and use "visual_mode": "character" whenever explaining steps, rules, numbers, concepts, or callouts so "${profile.character_design.characterName}" explains them on stage instead of generic stock pictures.`,
    );
  }
  if (profile.sample_examples.length > 0) {
    parts.push('Few-Shot Trained Examples to emulate closely:');
    profile.sample_examples.forEach((ex, idx) => {
      parts.push(
        `  Example ${idx + 1} Prompt: ${ex.user_prompt}\n  Example ${idx + 1} Ideal Style: ${ex.ideal_output}`,
      );
    });
  }
  return parts.join('\n');
}

export async function generateTrainedCharacterBlueprint(params: {
  goal: string;
  targetType?: AiTrainingProfile['target_type'];
  provider?: 'gemini' | 'ollama';
  model?: string;
  ollamaUrl?: string;
  ollamaModel?: string;
  freeTierOnly?: boolean;
}): Promise<{
  name: string;
  system_instructions: string;
  style_rules: string;
  sample_examples: AiTrainingExample[];
  character_design: CharacterDesignConfig;
  provider: 'gemini' | 'ollama';
  model: string;
}> {
  const goal = String(params.goal || '').trim();
  if (goal.length < 4) {
    throw new ProviderError('Enter a training description (at least 4 characters).', 400, 'BAD_TRAINING_INPUT', false);
  }
  const freeTierOnly = params.freeTierOnly !== false;
  const preferredProvider = params.provider || 'gemini';

  const prompt = [
    'Design a complete, practical AI creator & animated character training profile from this creator request:',
    `Goal: ${goal}`,
    `Focus: ${params.targetType || 'character_and_script'}`,
    '',
    'Return ONLY valid JSON with these exact keys:',
    '- "name": short memorable profile title (2-4 words)',
    '- "system_instructions": detailed persona & domain instructions guiding how the AI writes scripts, structures explanations, and designs character scenes (2-4 clear sentences)',
    '- "style_rules": concise rules for sentence length, pacing, spoken hooks, vocabulary, and when animated character vs photo is used',
    '- "sample_examples": array of 2 objects with "user_prompt" (a sample video topic) and "ideal_output" (an example 2-3 sentence hook + clear detail explanation written in this exact trained voice)',
    '- "character_design": object with keys:',
    '    * "characterName": short first name',
    '    * "roleTitle": short 2-3 word role label (e.g. "AI Educator", "Finance Coach")',
    '    * "avatarStyle": one of "mentor" | "analyst" | "storyteller" | "creator"',
    '    * "skinTone": hex color (e.g. "#f1c27d", "#d99b66", "#8d5524")',
    '    * "hairColor": hex color',
    '    * "hairStyle": one of "short" | "wavy" | "bun" | "spiky" | "hijab"',
    '    * "outfitColor": rich blazer/hoodie hex color (not neon)',
    '    * "accentColor": bright readable studio accent hex color',
    '    * "bgColor": deep studio backdrop hex color (e.g. "#0f172a")',
    '    * "accessories": one of "none" | "glasses" | "headset" | "collar_mic"',
    '    * "expression": one of "friendly" | "excited" | "focused"',
    '    * "presenterMode": "auto" or "character_only"',
  ].join('\n');

  const parseBlueprint = (
    rawObj: unknown,
    providerName: 'gemini' | 'ollama',
    modelName: string,
  ) => {
    const obj = (rawObj && typeof rawObj === 'object' ? rawObj : {}) as Record<string, unknown>;
    const charDesign = parseCharacterDesign(obj.character_design, String(obj.name || 'Alex'));
    const examples = parseTrainingExamples(obj.sample_examples);
    const sys = String(obj.system_instructions || '').trim();
    const rules = String(obj.style_rules || '').trim();
    if (!sys) {
      throw new ProviderError('AI returned empty system_instructions for training profile.', 502, 'MALFORMED_OUTPUT', true);
    }
    return {
      name: String(obj.name || `${charDesign.characterName} Studio Profile`).trim().slice(0, 60),
      system_instructions: sys.slice(0, 2000),
      style_rules: rules.slice(0, 1200),
      sample_examples: examples,
      character_design: charDesign,
      provider: providerName,
      model: modelName,
    };
  };

  const enforceFreeTier = isGeminiFreeTierOnly(freeTierOnly);
  let geminiErr: unknown = null;
  if ((preferredProvider === 'gemini' || !config.enableLegacyOllama) && config.geminiApiKey) {
    const ai = getGeminiClient();
    if (ai) {
      assertGeminiQuotaAvailable();
      const chain = buildGeminiFallbackChain(
        params.model || getDefaultGeminiModel(),
        enforceFreeTier,
      );
      const reqId = createGeminiRequestId('training_blueprint');
      let lastErr: unknown = null;
      for (const modelId of chain) {
        if (enforceFreeTier && isPaidOnlyGeminiModel(modelId)) continue;
        try {
          assertGeminiModelAllowed(modelId, { freeTierOnly: enforceFreeTier });
          const { result: res, latencyMs } = await withGeminiRetry(
            'training_blueprint',
            () =>
              ai.models.generateContent({
                model: modelId,
                contents: prompt,
                config: {
                  responseMimeType: 'application/json',
                  responseSchema: {
                    type: Type.OBJECT,
                    properties: {
                      name: { type: Type.STRING },
                      system_instructions: { type: Type.STRING },
                      style_rules: { type: Type.STRING },
                      sample_examples: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            user_prompt: { type: Type.STRING },
                            ideal_output: { type: Type.STRING },
                          },
                          required: ['user_prompt', 'ideal_output'],
                        },
                      },
                      character_design: {
                        type: Type.OBJECT,
                        properties: {
                          characterName: { type: Type.STRING },
                          roleTitle: { type: Type.STRING },
                          avatarStyle: { type: Type.STRING },
                          skinTone: { type: Type.STRING },
                          hairColor: { type: Type.STRING },
                          hairStyle: { type: Type.STRING },
                          outfitColor: { type: Type.STRING },
                          accentColor: { type: Type.STRING },
                          bgColor: { type: Type.STRING },
                          accessories: { type: Type.STRING },
                          expression: { type: Type.STRING },
                          presenterMode: { type: Type.STRING },
                        },
                        required: ['characterName', 'roleTitle', 'outfitColor', 'accentColor'],
                      },
                    },
                    required: ['name', 'system_instructions', 'style_rules', 'sample_examples', 'character_design'],
                  },
                },
              }),
            { model: modelId, timeoutMs: config.geminiTimeoutMs },
          );
          const usage = extractGeminiUsageMetadata(res);
          recordGeminiUsage({
            model: modelId,
            operation: 'training_blueprint',
            requestId: reqId,
            countedRequest: true,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            latencyMs,
            status: 'ok',
          });
          const parsed = extractJsonFromModelText(res.text || '');
          return parseBlueprint(parsed, 'gemini', modelId);
        } catch (err) {
          if (err instanceof GeminiGatewayError) {
            if (
              err.code === 'DAILY_QUOTA_EXCEEDED' ||
              err.code === 'PAID_MODEL_BLOCKED' ||
              err.code === 'INVALID_API_KEY'
            ) {
              throw new ProviderError(err.message, err.status, err.code, err.retryable);
            }
          }
          lastErr = err;
        }
      }
      geminiErr = lastErr;
      if (!params.ollamaUrl || !config.enableLegacyOllama) {
        throw new ProviderError(
          `Could not auto-generate training profile: ${redactSecrets(lastErr)}`,
          502,
          'TRAINING_GENERATION_FAILED',
          true,
        );
      }
    }
  }

  if (!config.enableLegacyOllama) {
    throw new ProviderError(
      'GEMINI_API_KEY is not configured and legacy Ollama is disabled in this environment.',
      503,
      'LEGACY_OLLAMA_DISABLED',
      false,
    );
  }

  // Ollama path (primary when selected in dev/legacy mode, or fallback when Gemini unavailable)
  const rawOllamaUrl = (params.ollamaUrl || config.ollamaUrl || '').trim();
  if (!rawOllamaUrl) {
    if (geminiErr) {
      throw new ProviderError(
        `Could not auto-generate training profile: ${redactSecrets(geminiErr)}`,
        502,
        'TRAINING_GENERATION_FAILED',
        true,
      );
    }
    throw new ProviderError('No Gemini API key or Ollama URL is configured to auto-build a training profile.', 422, 'NO_PROVIDER', false);
  }
  try {
    const baseUrl = validateOllamaUrl(rawOllamaUrl);
    const modelName = (params.ollamaModel || params.model || config.ollamaModel || 'llama3.2:latest').trim();
    const resp = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelName,
        stream: false,
        format: 'json',
        messages: [
          { role: 'system', content: 'Output only valid JSON matching the requested schema.' },
          { role: 'user', content: prompt },
        ],
      }),
    });
    if (!resp.ok) {
      throw new ProviderError(`Ollama training blueprint failed (HTTP ${resp.status}).`, 502, 'OLLAMA_ERROR', true);
    }
    const data = (await resp.json()) as { message?: { content?: string } };
    const parsed = extractJsonFromModelText(data.message?.content || '');
    return parseBlueprint(parsed, 'ollama', modelName);
  } catch (ollamaErr) {
    if (geminiErr) {
      throw new ProviderError(
        `Could not auto-generate training profile: ${redactSecrets(geminiErr)}`,
        502,
        'TRAINING_GENERATION_FAILED',
        true,
      );
    }
    if (ollamaErr instanceof ProviderError) throw ollamaErr;
    throw new ProviderError(
      `Ollama training blueprint failed (${redactSecrets(ollamaErr)}). Verify Ollama and your tunnel URL.`,
      503,
      'OLLAMA_OUTAGE',
      true,
    );
  }
}

export async function createOllamaTrainedModel(params: {
  ollamaUrl: string;
  baseModel: string;
  customModelName: string;
  profile: {
    system_instructions: string;
    style_rules: string;
    sample_examples: AiTrainingExample[];
    character_design: CharacterDesignConfig;
  };
  fetchFn?: typeof fetch;
}): Promise<{ model: string; status: string }> {
  const baseUrl = validateOllamaUrl(params.ollamaUrl);
  if (!baseUrl) {
    throw new ProviderError('Connect a valid Ollama URL before training a custom Ollama model.', 422, 'MISSING_OLLAMA_URL', false);
  }
  const baseModel = String(params.baseModel || '').trim();
  if (!baseModel) {
    throw new ProviderError('Specify a base Ollama model (e.g. llama3.2:latest).', 400, 'MISSING_BASE_MODEL', false);
  }
  const cleanName = String(params.customModelName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  if (!cleanName) {
    throw new ProviderError('Provide a valid custom model name (letters, numbers, dashes).', 400, 'BAD_MODEL_NAME', false);
  }

  const systemText = [
    `You are "${params.profile.character_design.characterName}" (${params.profile.character_design.roleTitle}), a short-form creator studio AI & animated explainer character designer.`,
    params.profile.system_instructions,
    params.profile.style_rules ? `Style Rules:\n${params.profile.style_rules}` : '',
    `Character Design Spec: outfit=${params.profile.character_design.outfitColor}, accent=${params.profile.character_design.accentColor}, hair=${params.profile.character_design.hairStyle}, accessories=${params.profile.character_design.accessories}.`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const fetchImpl = params.fetchFn || fetch;
  const messagesPayload: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: systemText },
  ];
  for (const ex of params.profile.sample_examples) {
    if (ex.user_prompt && ex.ideal_output) {
      messagesPayload.push({ role: 'user', content: ex.user_prompt });
      messagesPayload.push({ role: 'assistant', content: ex.ideal_output });
    }
  }

  const res = await fetchImpl(`${baseUrl}/api/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: cleanName,
      from: baseModel,
      system: systemText,
      messages: messagesPayload,
      stream: false,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new ProviderError(
      `Ollama /api/create failed (HTTP ${res.status}): ${errText.slice(0, 220) || 'check base model name'}`,
      502,
      'OLLAMA_CREATE_FAILED',
      true,
    );
  }
  const body = (await res.json().catch(() => ({}))) as { status?: string };
  return {
    model: cleanName,
    status: body.status || 'success',
  };
}

export interface TrainingDatasetRecord {
  instruction: string;
  input: string;
  output: string;
  source: string;
  quality_score: number;
}

export function exportTrainingDatasetJsonl(
  db: Database.Database,
  ownerUid: string,
  options?: { channelId?: number; minScore?: number },
): {
  jsonl: string;
  recordsCount: number;
  deduplicatedCount: number;
  rejectedCount: number;
} {
  const minScore = options?.minScore ?? 60;
  const seenInstructions = new Set<string>();
  const validRecords: TrainingDatasetRecord[] = [];
  let rejectedCount = 0;

  const pushCandidate = (rec: TrainingDatasetRecord) => {
    const norm = `${rec.instruction}::${rec.input}`.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!rec.instruction.trim() || rec.output.trim().length < 25 || rec.quality_score < minScore) {
      rejectedCount++;
      return;
    }
    if (seenInstructions.has(norm)) {
      rejectedCount++;
      return;
    }
    seenInstructions.add(norm);
    validRecords.push(rec);
  };

  // 1) Explicit curated training_examples table
  const exRows = options?.channelId
    ? (db
        .prepare(
          `SELECT user_prompt, ideal_output, quality_score, source_type
           FROM training_examples
           WHERE owner_uid = ? AND (channel_id = ? OR channel_id IS NULL) AND approved = 1
           ORDER BY quality_score DESC, created_at DESC LIMIT 200`,
        )
        .all(ownerUid, options.channelId) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `SELECT user_prompt, ideal_output, quality_score, source_type
           FROM training_examples
           WHERE owner_uid = ? AND approved = 1
           ORDER BY quality_score DESC, created_at DESC LIMIT 200`,
        )
        .all(ownerUid) as Array<Record<string, unknown>>);

  for (const r of exRows) {
    pushCandidate({
      instruction: String(r.user_prompt || ''),
      input: '',
      output: String(r.ideal_output || ''),
      source: String(r.source_type || 'curated'),
      quality_score: Number(r.quality_score ?? 85),
    });
  }

  // 2) Active AI training profiles few-shot examples
  const profileRows = db
    .prepare('SELECT name, style_rules, sample_examples_json FROM ai_training_profiles WHERE owner_uid = ?')
    .all(ownerUid) as Array<{ name: string; style_rules: string; sample_examples_json: string }>;
  for (const pr of profileRows) {
    for (const ex of parseTrainingExamples(JSON.parse(pr.sample_examples_json || '[]'))) {
      pushCandidate({
        instruction: ex.user_prompt,
        input: pr.style_rules ? `Style: ${pr.style_rules}` : '',
        output: ex.ideal_output,
        source: `profile:${pr.name}`,
        quality_score: 90,
      });
    }
  }

  // 3) Published approved high-quality channel projects
  const pubRows = options?.channelId
    ? (db
        .prepare(
          `SELECT cp.topic, cp.title, cp.hook, cp.script, cp.language, cp.quality_checked
           FROM content_projects cp
           WHERE cp.owner_uid = ? AND cp.channel_id = ? AND cp.approval_status = 'approved'
             AND cp.status IN ('ready', 'published')
           ORDER BY cp.updated_at DESC LIMIT 100`,
        )
        .all(ownerUid, options.channelId) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `SELECT cp.topic, cp.title, cp.hook, cp.script, cp.language, cp.quality_checked
           FROM content_projects cp
           WHERE cp.owner_uid = ? AND cp.approval_status = 'approved'
             AND cp.status IN ('ready', 'published')
           ORDER BY cp.updated_at DESC LIMIT 100`,
        )
        .all(ownerUid) as Array<Record<string, unknown>>);

  for (const cp of pubRows) {
    pushCandidate({
      instruction: `Write a concise engaging ${String(cp.language || 'English')} creator script about: ${String(cp.topic || cp.title || '')}`,
      input: '',
      output: JSON.stringify({
        title: String(cp.title || ''),
        hook: String(cp.hook || ''),
        script: String(cp.script || ''),
      }),
      source: 'published_content',
      quality_score: Number(cp.quality_checked || 1) === 1 ? 88 : 65,
    });
  }

  const jsonl = validRecords.map((r) => JSON.stringify(r)).join('\n') + (validRecords.length ? '\n' : '');
  return {
    jsonl,
    recordsCount: validRecords.length,
    deduplicatedCount: validRecords.length,
    rejectedCount,
  };
}

