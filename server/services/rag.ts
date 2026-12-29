import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { config, validateOllamaUrl } from '../config.ts';
import { nowIso, recordUsageEntry } from '../db.ts';
import { asDbClient, type DbClient } from '../db/client.ts';
import {
  assertGeminiQuotaAvailable,
  classifyGeminiApiError,
  createGeminiRequestId,
  GeminiGatewayError,
  getDefaultGeminiEmbeddingModel,
  getGeminiClient,
  recordGeminiUsage,
  withGeminiRetry,
} from './geminiGateway.ts';

export function chunkDocumentText(text: string, chunkSize = 600, overlap = 80): string[] {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= chunkSize) return [clean];

  const chunks: string[] = [];
  let start = 0;
  const safeOverlap = Math.min(Math.floor(chunkSize / 3), Math.max(0, overlap));
  while (start < clean.length) {
    let end = Math.min(clean.length, start + chunkSize);
    if (end < clean.length) {
      const boundary = clean.lastIndexOf(' ', end);
      if (boundary > start + Math.floor(chunkSize * 0.5)) {
        end = boundary;
      }
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - safeOverlap);
  }
  return chunks;
}

export function computeDeterministicHashEmbedding(text: string, dims = 96): number[] {
  const vec = new Array<number>(dims).fill(0);
  const tokens = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
  if (tokens.length === 0) return vec;
  for (const tok of tokens) {
    const hash = crypto.createHash('sha256').update(tok).digest();
    const idx = hash.readUInt16BE(0) % dims;
    const sign = (hash[2] & 1) === 0 ? 1 : -1;
    vec[idx] += sign;
  }
  const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0)) || 1;
  return vec.map((v) => Math.round((v / norm) * 1_000_000) / 1_000_000);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

const QUERY_EMBED_CACHE_MAX = 200;
const queryEmbedCache = new Map<string, { vector: number[]; model: string; provider: 'ollama' | 'gemini' | 'lexical'; createdAt: number }>();
const QUERY_EMBED_CACHE_TTL_MS = 10 * 60 * 1000;

export function clearRagEmbeddingCache(): void {
  queryEmbedCache.clear();
}

export async function generateEmbeddingVector(
  text: string,
  options?: {
    ollamaUrl?: string;
    ollamaEmbedModel?: string;
    preferProvider?: 'ollama' | 'gemini';
    strict?: boolean;
    requestId?: string;
    db?: Database.Database | null;
    fetchFn?: typeof fetch;
  },
): Promise<{ vector: number[]; model: string; provider: 'ollama' | 'gemini' | 'lexical'; dims: number }> {
  const clean = String(text || '').trim().slice(0, 8000);
  const fetchFn = options?.fetchFn || fetch;
  // Phase B: Gemini-first by default; Ollama only when explicitly requested AND enabled.
  const preferOllama = options?.preferProvider === 'ollama' && Boolean(config.enableLegacyOllama);
  const geminiEmbedModel = getDefaultGeminiEmbeddingModel();
  const embedDims = config.geminiEmbeddingDimensions > 0 ? config.geminiEmbeddingDimensions : undefined;

  const tryOllama = async () => {
    if (!config.enableLegacyOllama) return null;
    const rawUrl = (options?.ollamaUrl || config.ollamaUrl || '').trim();
    if (!rawUrl) return null;
    const baseUrl = validateOllamaUrl(rawUrl);
    const model = (options?.ollamaEmbedModel || 'nomic-embed-text').trim();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const res = await fetchFn(`${baseUrl}/api/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({ model, prompt: clean }),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { embedding?: number[] };
      if (Array.isArray(body.embedding) && body.embedding.length > 0) {
        const vector = body.embedding.map(Number);
        return { vector, model, provider: 'ollama' as const, dims: vector.length };
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const tryGemini = async () => {
    const ai = getGeminiClient();
    if (!ai) return null;
    assertGeminiQuotaAvailable(options?.db);
    try {
      const { result: res, latencyMs } = await withGeminiRetry(
        'embed_content',
        () =>
          ai.models.embedContent({
            model: geminiEmbedModel,
            contents: clean,
            ...(embedDims ? { config: { outputDimensionality: embedDims } } : {}),
          }),
        { model: geminiEmbedModel, timeoutMs: 20000 },
      );
      const values = res.embeddings?.[0]?.values;
      if (Array.isArray(values) && values.length > 0) {
        const vector = values.map(Number);
        recordGeminiUsage({
          db: options?.db,
          model: geminiEmbedModel,
          operation: 'rag_embed',
          requestId: options?.requestId,
          countedRequest: Boolean(options?.requestId),
          latencyMs,
          status: 'ok',
          metadata: { dims: vector.length },
        });
        return { vector, model: geminiEmbedModel, provider: 'gemini' as const, dims: vector.length };
      }
      return null;
    } catch (err) {
      const classified = classifyGeminiApiError(err, geminiEmbedModel);
      if (
        options?.strict ||
        classified.code === 'DAILY_QUOTA_EXCEEDED' ||
        classified.code === 'INVALID_API_KEY' ||
        classified.code === 'PAID_MODEL_BLOCKED'
      ) {
        throw classified;
      }
      return null;
    }
  };

  if (preferOllama) {
    const o = await tryOllama();
    if (o) return o;
    const g = await tryGemini();
    if (g) return g;
  } else {
    const g = await tryGemini();
    if (g) return g;
    if (options?.preferProvider === 'ollama' || (config.enableLegacyOllama && options?.ollamaUrl)) {
      const o = await tryOllama();
      if (o) return o;
    }
  }

  if (options?.strict) {
    throw new GeminiGatewayError(
      'Embedding provider unavailable and strict embedding mode prevented lexical fallback.',
      503,
      'EMBEDDING_UNAVAILABLE',
      true,
    );
  }

  const vector = computeDeterministicHashEmbedding(clean);
  return {
    vector,
    model: 'lexical-hash-v1',
    provider: 'lexical',
    dims: vector.length,
  };
}

export async function ingestKnowledgeDocument(
  db: Database.Database | DbClient,
  params: {
    tenantId: string;
    ownerUid: string;
    channelId?: number | null;
    sourceType: string;
    sourceId?: string | null;
    title: string;
    text: string;
    metadata?: Record<string, unknown>;
    ollamaUrl?: string;
    ollamaEmbedModel?: string;
    fetchFn?: typeof fetch;
  },
): Promise<{ insertedChunks: number; embeddingModel: string }> {
  const client = asDbClient(db);
  const chunks = chunkDocumentText(params.text, 650, 90);
  if (chunks.length === 0) return { insertedChunks: 0, embeddingModel: 'none' };

  const ts = nowIso();
  const reqId = createGeminiRequestId('rag_ingest');
  let lastModel = 'lexical-hash-v1';
  let lastProvider: 'gemini' | 'ollama' | 'lexical' = 'lexical';

  for (let i = 0; i < chunks.length; i++) {
    const chunkText = chunks[i];
    const emb = await generateEmbeddingVector(`${params.title}\n${chunkText}`, {
      ollamaUrl: params.ollamaUrl,
      ollamaEmbedModel: params.ollamaEmbedModel,
      requestId: reqId,
      db: 'dialect' in db ? undefined : db,
      fetchFn: params.fetchFn,
    });
    lastModel = emb.model;
    lastProvider = emb.provider;

    const mergedMeta = {
      ...(params.metadata || {}),
      embedding_provider: emb.provider,
      embedding_model: emb.model,
      embedding_version: emb.provider === 'gemini' ? 'v2' : emb.provider === 'lexical' ? 'v1' : 'ollama',
      embedding_dims: emb.dims,
      embedding_status: emb.provider === 'lexical' ? 'lexical_fallback' : 'ok',
    };

    await client.run(
      `INSERT INTO knowledge_chunks (
         tenant_id, owner_uid, channel_id, source_type, source_id, title,
         chunk_text, chunk_index, embedding_json, embedding_model, metadata_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.tenantId,
        params.ownerUid,
        params.channelId ?? null,
        params.sourceType,
        params.sourceId ?? null,
        params.title.slice(0, 180),
        chunkText,
        i,
        JSON.stringify(emb.vector),
        emb.model,
        JSON.stringify(mergedMeta),
        ts,
      ],
    );
  }

  if (!('dialect' in db)) {
    recordUsageEntry(db, {
      tenantId: params.tenantId,
      ownerUid: params.ownerUid,
      provider: lastProvider,
      model: lastModel,
      operation: 'rag_ingest',
      units: chunks.length,
      metadata: { request_id: reqId, counted_request: 0 },
    });
  }

  return { insertedChunks: chunks.length, embeddingModel: lastModel };
}

export interface RagRetrievalMatch {
  id: number;
  title: string;
  source_type: string;
  chunk_text: string;
  score: number;
  embedding_model: string;
  metadata: Record<string, unknown>;
}

export async function retrieveChannelRagContext(
  db: Database.Database | DbClient,
  params: {
    tenantId: string;
    ownerUid: string;
    channelId?: number | null;
    query: string;
    limit?: number;
    ollamaUrl?: string;
    ollamaEmbedModel?: string;
    fetchFn?: typeof fetch;
  },
): Promise<{ matches: RagRetrievalMatch[]; formattedContext: string }> {
  const client = asDbClient(db);
  const limit = Math.min(12, Math.max(1, params.limit || 5));
  const rows = params.channelId
    ? await client.all<Record<string, unknown>>(
        `SELECT id, title, source_type, chunk_text, embedding_json, embedding_model, metadata_json
         FROM knowledge_chunks
         WHERE tenant_id = ? AND owner_uid = ? AND (channel_id = ? OR channel_id IS NULL)
         ORDER BY created_at DESC LIMIT 250`,
        [params.tenantId, params.ownerUid, params.channelId],
      )
    : await client.all<Record<string, unknown>>(
        `SELECT id, title, source_type, chunk_text, embedding_json, embedding_model, metadata_json
         FROM knowledge_chunks
         WHERE tenant_id = ? AND owner_uid = ?
         ORDER BY created_at DESC LIMIT 250`,
        [params.tenantId, params.ownerUid],
      );

  if (rows.length === 0) {
    return { matches: [], formattedContext: '' };
  }

  const queryVecCache = new Map<string, number[]>();
  const getQueryVecForModel = async (targetModel: string): Promise<number[]> => {
    const key = targetModel.startsWith('lexical')
      ? 'lexical'
      : targetModel.includes('gemini')
        ? 'gemini'
        : `ollama:${targetModel}`;
    const existing = queryVecCache.get(key);
    if (existing) return existing;

    const globalKey = `${key}:${params.query.trim().toLowerCase().slice(0, 240)}`;
    const cached = queryEmbedCache.get(globalKey);
    if (cached && Date.now() - cached.createdAt < QUERY_EMBED_CACHE_TTL_MS) {
      queryVecCache.set(key, cached.vector);
      return cached.vector;
    }

    let vec: number[];
    if (key === 'lexical') {
      vec = computeDeterministicHashEmbedding(params.query);
    } else {
      const emb = await generateEmbeddingVector(params.query, {
        ollamaUrl: params.ollamaUrl,
        ollamaEmbedModel: targetModel,
        preferProvider: key === 'gemini' ? 'gemini' : 'ollama',
        db: 'dialect' in db ? undefined : db,
        fetchFn: params.fetchFn,
      });
      vec = emb.vector;
      if (queryEmbedCache.size >= QUERY_EMBED_CACHE_MAX) {
        const oldest = queryEmbedCache.keys().next().value;
        if (oldest) queryEmbedCache.delete(oldest);
      }
      queryEmbedCache.set(globalKey, {
        vector: vec,
        model: emb.model,
        provider: emb.provider,
        createdAt: Date.now(),
      });
    }
    queryVecCache.set(key, vec);
    return vec;
  };

  const queryTerms = params.query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 3);

  const scored: RagRetrievalMatch[] = [];
  for (const r of rows) {
    const embModel = String(r.embedding_model || 'lexical-hash-v1');
    let chunkVec: number[] = [];
    try {
      chunkVec = JSON.parse(String(r.embedding_json || '[]')) as number[];
    } catch {
      chunkVec = [];
    }
    const qVec = await getQueryVecForModel(embModel);
    const vecSim = chunkVec.length === qVec.length && chunkVec.length > 0 ? cosineSimilarity(qVec, chunkVec) : 0;

    // Slight lexical tie-breaker boost for exact keyword hits
    const textLower = `${String(r.title || '')} ${String(r.chunk_text || '')}`.toLowerCase();
    const lexicalHits = queryTerms.filter((t) => textLower.includes(t)).length;
    const lexicalBoost = queryTerms.length > 0 ? Math.min(0.25, (lexicalHits / queryTerms.length) * 0.25) : 0;
    const finalScore = Math.round((vecSim + lexicalBoost) * 1000) / 1000;

    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(String(r.metadata_json || '{}')) as Record<string, unknown>;
    } catch {
      metadata = {};
    }

    scored.push({
      id: Number(r.id),
      title: String(r.title || ''),
      source_type: String(r.source_type || 'note'),
      chunk_text: String(r.chunk_text || ''),
      score: finalScore,
      embedding_model: embModel,
      metadata,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, limit).filter((m) => m.score > 0.02);
  const formattedContext = top
    .map((m, i) => `[Memory ${i + 1} · ${m.source_type} · score=${m.score}] ${m.title}: ${m.chunk_text}`)
    .join('\n');

  return { matches: top, formattedContext };
}

export async function recordAnalyticsLearningInsight(
  db: Database.Database,
  params: {
    tenantId: string;
    ownerUid: string;
    channelId: number;
    title: string;
    summaryText: string;
    metrics: Record<string, unknown>;
  },
): Promise<{ insertedChunks: number }> {
  return ingestKnowledgeDocument(db, {
    tenantId: params.tenantId,
    ownerUid: params.ownerUid,
    channelId: params.channelId,
    sourceType: 'performance_insight',
    sourceId: `analytics-${params.channelId}-${Date.now()}`,
    title: params.title,
    text: params.summaryText,
    metadata: params.metrics,
  });
}
