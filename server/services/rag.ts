import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import type Database from 'better-sqlite3';
import { config, validateOllamaUrl } from '../config.ts';
import { nowIso, recordUsageEntry } from '../db.ts';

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

export async function generateEmbeddingVector(
  text: string,
  options?: {
    ollamaUrl?: string;
    ollamaEmbedModel?: string;
    preferProvider?: 'ollama' | 'gemini';
    fetchFn?: typeof fetch;
  },
): Promise<{ vector: number[]; model: string; provider: 'ollama' | 'gemini' | 'lexical' }> {
  const clean = String(text || '').trim().slice(0, 8000);
  const fetchFn = options?.fetchFn || fetch;
  const preferOllama = options?.preferProvider !== 'gemini';

  const tryOllama = async () => {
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
        return { vector: body.embedding.map(Number), model, provider: 'ollama' as const };
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const tryGemini = async () => {
    if (!config.geminiApiKey) return null;
    try {
      const ai = new GoogleGenAI({
        apiKey: config.geminiApiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      const res = await ai.models.embedContent({
        model: 'gemini-embedding-2',
        contents: clean,
      });
      const values = res.embeddings?.[0]?.values;
      if (Array.isArray(values) && values.length > 0) {
        return { vector: values.map(Number), model: 'gemini-embedding-2', provider: 'gemini' as const };
      }
      return null;
    } catch {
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
    const o = await tryOllama();
    if (o) return o;
  }

  return {
    vector: computeDeterministicHashEmbedding(clean),
    model: 'lexical-hash-v1',
    provider: 'lexical',
  };
}

export async function ingestKnowledgeDocument(
  db: Database.Database,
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
  const chunks = chunkDocumentText(params.text, 650, 90);
  if (chunks.length === 0) return { insertedChunks: 0, embeddingModel: 'none' };

  const ts = nowIso();
  let lastModel = 'lexical-hash-v1';

  for (let i = 0; i < chunks.length; i++) {
    const chunkText = chunks[i];
    const emb = await generateEmbeddingVector(`${params.title}\n${chunkText}`, {
      ollamaUrl: params.ollamaUrl,
      ollamaEmbedModel: params.ollamaEmbedModel,
      fetchFn: params.fetchFn,
    });
    lastModel = emb.model;

    db.prepare(
      `INSERT INTO knowledge_chunks (
         tenant_id, owner_uid, channel_id, source_type, source_id, title,
         chunk_text, chunk_index, embedding_json, embedding_model, metadata_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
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
      JSON.stringify(params.metadata || {}),
      ts,
    );
  }

  recordUsageEntry(db, {
    tenantId: params.tenantId,
    ownerUid: params.ownerUid,
    provider: lastModel.includes('gemini') ? 'gemini' : 'ollama',
    model: lastModel,
    operation: 'rag_ingest',
    units: chunks.length,
  });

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
  db: Database.Database,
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
  const limit = Math.min(12, Math.max(1, params.limit || 5));
  const rows = params.channelId
    ? (db
        .prepare(
          `SELECT id, title, source_type, chunk_text, embedding_json, embedding_model, metadata_json
           FROM knowledge_chunks
           WHERE tenant_id = ? AND owner_uid = ? AND (channel_id = ? OR channel_id IS NULL)
           ORDER BY created_at DESC LIMIT 250`,
        )
        .all(params.tenantId, params.ownerUid, params.channelId) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `SELECT id, title, source_type, chunk_text, embedding_json, embedding_model, metadata_json
           FROM knowledge_chunks
           WHERE tenant_id = ? AND owner_uid = ?
           ORDER BY created_at DESC LIMIT 250`,
        )
        .all(params.tenantId, params.ownerUid) as Array<Record<string, unknown>>);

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

    let vec: number[];
    if (key === 'lexical') {
      vec = computeDeterministicHashEmbedding(params.query);
    } else {
      const emb = await generateEmbeddingVector(params.query, {
        ollamaUrl: params.ollamaUrl,
        ollamaEmbedModel: targetModel,
        preferProvider: key === 'gemini' ? 'gemini' : 'ollama',
        fetchFn: params.fetchFn,
      });
      vec = emb.vector;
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
