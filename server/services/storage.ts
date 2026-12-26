import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config, redactSecrets } from '../config.ts';

export interface StorageChecklistItem {
  key: string;
  label: string;
  configured: boolean;
}

export function getMediaStorageStatus() {
  const provider = config.mediaStorageProvider;
  const defaultBucket = config.defaultBucket;

  if (provider === 'firebase_default') {
    const items: StorageChecklistItem[] = [
      {
        key: 'DEFAULT_BUCKET',
        label: `Firebase / Google Default Bucket (${defaultBucket || 'unset'}) from firebase-applet-config.json`,
        configured: Boolean(defaultBucket),
      },
      {
        key: 'FIREBASE_AUTH_STAGING',
        label: 'Signed-in user stages rendered MP4 into reels/<uid>/ in the default bucket (no S3 or AWS account needed)',
        configured: Boolean(defaultBucket),
      },
      {
        key: 'GEMINI_DEFAULT_FILES',
        label: 'Gemini Files API (free 48h staging via GEMINI_API_KEY) available for multimodal AI media staging',
        configured: Boolean(config.geminiApiKey),
      },
    ];
    return {
      provider,
      defaultBucket,
      geminiFilesAvailable: Boolean(config.geminiApiKey),
      ready: Boolean(defaultBucket),
      ttlSeconds: config.mediaSignedUrlTtlSeconds,
      items,
    };
  }

  if (provider === 'gemini_files') {
    const items: StorageChecklistItem[] = [
      {
        key: 'GEMINI_API_KEY',
        label: 'Free Gemini Files API bucket (48h ephemeral Google file storage)',
        configured: Boolean(config.geminiApiKey),
      },
      {
        key: 'DEFAULT_BUCKET',
        label: `Firebase Default Bucket (${defaultBucket || 'unset'}) required for Meta Instagram HTTPS video_url delivery`,
        configured: Boolean(defaultBucket),
      },
    ];
    return {
      provider,
      defaultBucket,
      geminiFilesAvailable: Boolean(config.geminiApiKey),
      ready: Boolean(defaultBucket),
      ttlSeconds: config.mediaSignedUrlTtlSeconds,
      items,
    };
  }

  if (provider === 's3') {
    const items: StorageChecklistItem[] = [
      {
        key: 'MEDIA_STORAGE_PROVIDER',
        label: 'MEDIA_STORAGE_PROVIDER=s3 (optional AWS S3 / Cloudflare R2 / MinIO override)',
        configured: true,
      },
      { key: 'S3_BUCKET', label: 'Target S3/R2 bucket name', configured: Boolean(config.s3Bucket) },
      { key: 'S3_REGION', label: 'Bucket region (use auto for Cloudflare R2)', configured: Boolean(config.s3Region) },
      { key: 'S3_ACCESS_KEY_ID', label: 'Object storage access key ID', configured: Boolean(config.s3AccessKeyId) },
      { key: 'S3_SECRET_ACCESS_KEY', label: 'Object storage secret key', configured: Boolean(config.s3SecretAccessKey) },
    ];
    return {
      provider,
      defaultBucket,
      geminiFilesAvailable: Boolean(config.geminiApiKey),
      ready: items.every((i) => i.configured),
      ttlSeconds: config.mediaSignedUrlTtlSeconds,
      items,
    };
  }

  return {
    provider: 'none',
    defaultBucket,
    geminiFilesAvailable: Boolean(config.geminiApiKey),
    ready: false,
    ttlSeconds: config.mediaSignedUrlTtlSeconds,
    items: [
      {
        key: 'DEFAULT_BUCKET',
        label: 'No default storageBucket found in firebase-applet-config.json',
        configured: false,
      },
    ],
  };
}

export function isValidDefaultBucketUrl(rawUrl: string, ownerUid: string): boolean {
  if (!rawUrl || !config.defaultBucket) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const bucket = config.defaultBucket;
    const safeUid = ownerUid.replace(/[^a-zA-Z0-9_-]/g, '_');
    const allowedPrefixes = [`reels/${safeUid}/`, `users/${safeUid}/projects/`];
    const isFirebaseDownloadUrl =
      parsed.hostname === 'firebasestorage.googleapis.com' &&
      parsed.pathname.startsWith(`/v0/b/${bucket}/o/`) &&
      (() => {
        const decodedPath = decodeURIComponent(parsed.pathname);
        return allowedPrefixes.some((prefix) => decodedPath.includes(`/o/${prefix}`));
      })();
    const isGcsDefaultUrl =
      parsed.hostname === 'storage.googleapis.com' &&
      allowedPrefixes.some((prefix) => parsed.pathname.startsWith(`/${bucket}/${prefix}`));
    return isFirebaseDownloadUrl || isGcsDefaultUrl;
  } catch {
    return false;
  }
}

export function isGeminiStagedFileValid(
  project: { gemini_file_uri?: string | null; gemini_file_expires_at?: string | null },
  safetyMarginMs = 5 * 60 * 1000,
): boolean {
  const uri = String(project?.gemini_file_uri || '').trim();
  if (!uri) return false;
  const expiresRaw = String(project?.gemini_file_expires_at || '').trim();
  if (!expiresRaw) return false;
  const expiresMs = Date.parse(expiresRaw);
  if (!Number.isFinite(expiresMs)) return false;
  return expiresMs - safetyMarginMs > Date.now();
}

function isRetryableGeminiUploadError(err: unknown): boolean {
  const msg = redactSecrets(err).toLowerCase();
  const status = Number((err as { status?: number; code?: number })?.status || (err as { code?: number })?.code || 0);
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  return /(429|rate limit|resource exhausted|500|502|503|504|timeout|timed out|econnreset|etimedout|network|fetch failed)/.test(msg);
}

export async function stageVideoToGeminiDefaultFiles(params: {
  filePath: string;
  displayName: string;
  maxRetries?: number;
}): Promise<{ name: string; uri: string; mimeType: string; expirationTime?: string }> {
  if (!config.geminiApiKey) {
    throw Object.assign(new Error('GEMINI_API_KEY is required to stage media in the free Gemini Files bucket.'), {
      status: 503,
    });
  }
  const ai = new GoogleGenAI({
    apiKey: config.geminiApiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
  const maxRetries = Math.max(0, Math.min(3, params.maxRetries ?? 2));
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const uploaded = await ai.files.upload({
        file: params.filePath,
        config: {
          mimeType: 'video/mp4',
          displayName: params.displayName.slice(0, 120),
        },
      });
      if (!uploaded.uri || !uploaded.name) {
        throw new Error('Gemini Files API upload succeeded without returning a file URI.');
      }
      return {
        name: uploaded.name,
        uri: uploaded.uri,
        mimeType: uploaded.mimeType || 'video/mp4',
        expirationTime: uploaded.expirationTime,
      };
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isRetryableGeminiUploadError(err)) {
        const delayMs = 300 * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      break;
    }
  }
  throw Object.assign(new Error(`Gemini Files staging failed: ${redactSecrets(lastErr)}`), { status: 502 });
}

export async function deleteGeminiStagedFile(fileName: string): Promise<void> {
  if (!config.geminiApiKey || !fileName) return;
  const ai = new GoogleGenAI({
    apiKey: config.geminiApiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
  await ai.files.delete({ name: fileName }).catch(() => {});
}

function createS3Client(): S3Client {
  const status = getMediaStorageStatus();
  if (config.mediaStorageProvider !== 's3' || !status.ready) {
    const missing = status.items.filter((i) => !i.configured).map((i) => i.key);
    throw Object.assign(
      new Error(`S3 media storage is not configured. Missing: ${missing.join(', ')}`),
      { status: 503 },
    );
  }
  return new S3Client({
    region: config.s3Region,
    ...(config.s3Endpoint ? { endpoint: config.s3Endpoint } : {}),
    forcePathStyle: config.s3ForcePathStyle,
    credentials: {
      accessKeyId: config.s3AccessKeyId,
      secretAccessKey: config.s3SecretAccessKey,
    },
  });
}

export async function uploadAndSignVideoForMeta(params: {
  filePath: string;
  ownerUid: string;
  channelId: number;
  contentId: number;
}): Promise<{ objectKey: string; signedUrl: string; expiresAt: string; cleanup: () => Promise<void> }> {
  const client = createS3Client();
  const safeUid = params.ownerUid.replace(/[^a-zA-Z0-9_-]/g, '_');
  const objectKey = `reels/${safeUid}/channel-${params.channelId}/content-${params.contentId}-${Date.now()}.mp4`;
  const body = fs.readFileSync(params.filePath);

  await client.send(
    new PutObjectCommand({
      Bucket: config.s3Bucket,
      Key: objectKey,
      Body: body,
      ContentType: 'video/mp4',
    }),
  );

  const signedUrl = await getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: config.s3Bucket,
      Key: objectKey,
    }),
    { expiresIn: config.mediaSignedUrlTtlSeconds },
  );

  if (!signedUrl.startsWith('https://')) {
    await client.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: objectKey })).catch(() => {});
    throw Object.assign(
      new Error('Meta requires an HTTPS video_url. Configure an HTTPS S3/R2 endpoint for signed media delivery.'),
      { status: 422 },
    );
  }

  return {
    objectKey,
    signedUrl,
    expiresAt: new Date(Date.now() + config.mediaSignedUrlTtlSeconds * 1000).toISOString(),
    cleanup: async () => {
      await client.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: objectKey })).catch(() => {});
    },
  };
}

export function isObjectStorageConfigured(): boolean {
  return config.mediaStorageProvider === 's3' && getMediaStorageStatus().ready;
}

export async function uploadBufferToObjectStorage(params: {
  key: string;
  body: Buffer;
  contentType: string;
  metadata?: Record<string, string>;
}): Promise<{ key: string; sha256: string; sizeBytes: number; verified: boolean }> {
  const client = createS3Client();
  const sha256 = crypto.createHash('sha256').update(params.body).digest('hex');
  await client.send(
    new PutObjectCommand({
      Bucket: config.s3Bucket,
      Key: params.key,
      Body: params.body,
      ContentType: params.contentType,
      Metadata: {
        sha256,
        ...(params.metadata || {}),
      },
    }),
  );
  const head = await client.send(
    new HeadObjectCommand({
      Bucket: config.s3Bucket,
      Key: params.key,
    }),
  );
  const verified = Number(head.ContentLength || 0) === params.body.length;
  return {
    key: params.key,
    sha256,
    sizeBytes: params.body.length,
    verified,
  };
}

export async function downloadObjectFromStorage(key: string): Promise<Buffer> {
  const client = createS3Client();
  const res = await client.send(
    new GetObjectCommand({
      Bucket: config.s3Bucket,
      Key: key,
    }),
  );
  if (!res.Body) {
    throw new Error(`Object storage returned empty body for key "${key}".`);
  }
  const bytes = await res.Body.transformToByteArray();
  return Buffer.from(bytes);
}

export async function uploadRenderedAssetToObjectStorage(params: {
  ownerUid: string;
  channelId: number;
  contentId: number;
  kind: 'video' | 'thumbnail' | 'subtitles' | 'audio';
  filePath: string;
  contentType: string;
}): Promise<{ key: string; sha256: string; sizeBytes: number; verified: boolean }> {
  const safeUid = params.ownerUid.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeBase = path.basename(params.filePath).replace(/[^a-zA-Z0-9._-]/g, '_');
  const key = `users/${safeUid}/projects/${params.contentId}/${params.kind}/${safeBase}`;
  const body = fs.readFileSync(params.filePath);
  return uploadBufferToObjectStorage({
    key,
    body,
    contentType: params.contentType,
    metadata: {
      owner_uid: safeUid,
      channel_id: String(params.channelId),
      content_id: String(params.contentId),
      asset_kind: params.kind,
    },
  });
}

/**
 * Validates that a private R2 object key strictly belongs to the requesting owner
 * and cannot escape via traversal segments, null bytes, or cross-tenant prefixes.
 */
export function assertOwnedObjectKey(
  key: string,
  ownerUid: string,
  allowedRoots: readonly ('users' | 'reels' | 'reels-staging')[] = ['users', 'reels', 'reels-staging'],
): string {
  const cleanKey = String(key || '').trim();
  const safeUid = String(ownerUid || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!safeUid || !cleanKey || cleanKey.includes('\0') || cleanKey.includes('..') || cleanKey.includes('//') || cleanKey.startsWith('/')) {
    throw Object.assign(new Error('Invalid or unsafe object storage key.'), { status: 403 });
  }
  const allowed = allowedRoots.some((root) => cleanKey.startsWith(`${root}/${safeUid}/`));
  if (!allowed) {
    throw Object.assign(new Error('Access denied: object key does not belong to this account.'), { status: 403 });
  }
  return cleanKey;
}

/**
 * Generates a short-lived HTTPS presigned GET URL for a private R2 object
 * after validating strict ownership.
 */
export async function getPresignedDownloadUrl(params: {
  key: string;
  ownerUid: string;
  expiresInSeconds?: number;
  allowedRoots?: readonly ('users' | 'reels' | 'reels-staging')[];
}): Promise<{ url: string; expiresAt: string }> {
  const safeKey = assertOwnedObjectKey(params.key, params.ownerUid, params.allowedRoots);
  const ttl = Math.min(7200, Math.max(60, Math.floor(params.expiresInSeconds ?? 900)));
  const client = createS3Client();
  const url = await getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: config.s3Bucket,
      Key: safeKey,
    }),
    { expiresIn: ttl },
  );
  if (!url.startsWith('https://')) {
    throw Object.assign(new Error('Presigned URL must use HTTPS.'), { status: 422 });
  }
  return { url, expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
}

/**
 * Native S3/R2 multipart upload for files > 20 MB with AbortMultipartUpload cleanup
 * on error so partial bytes never linger as charged storage.
 */
export async function uploadLargeFileMultipart(params: {
  key: string;
  ownerUid: string;
  filePath: string;
  contentType: string;
  partSizeBytes?: number;
  metadata?: Record<string, string>;
}): Promise<{ key: string; sha256: string; sizeBytes: number; partsUploaded: number; verified: boolean }> {
  const safeKey = assertOwnedObjectKey(params.key, params.ownerUid);
  const client = createS3Client();
  const body = fs.readFileSync(params.filePath);
  const sha256 = crypto.createHash('sha256').update(body).digest('hex');
  const partSize = Math.max(5 * 1024 * 1024, params.partSizeBytes ?? 10 * 1024 * 1024);

  if (body.length <= partSize) {
    const single = await uploadBufferToObjectStorage({
      key: safeKey,
      body,
      contentType: params.contentType,
      metadata: params.metadata,
    });
    return { ...single, partsUploaded: 1 };
  }

  const created = await client.send(
    new CreateMultipartUploadCommand({
      Bucket: config.s3Bucket,
      Key: safeKey,
      ContentType: params.contentType,
      Metadata: { sha256, ...(params.metadata || {}) },
    }),
  );
  const uploadId = created.UploadId;
  if (!uploadId) {
    throw new Error('R2 multipart upload initiation did not return an UploadId.');
  }

  try {
    const completedParts: Array<{ ETag: string; PartNumber: number }> = [];
    let partNumber = 1;
    for (let offset = 0; offset < body.length; offset += partSize) {
      const chunk = body.subarray(offset, Math.min(offset + partSize, body.length));
      const up = await client.send(
        new UploadPartCommand({
          Bucket: config.s3Bucket,
          Key: safeKey,
          UploadId: uploadId,
          PartNumber: partNumber,
          Body: chunk,
        }),
      );
      if (!up.ETag) {
        throw new Error(`Missing ETag for multipart part ${partNumber}.`);
      }
      completedParts.push({ ETag: up.ETag, PartNumber: partNumber });
      partNumber += 1;
    }

    await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: config.s3Bucket,
        Key: safeKey,
        UploadId: uploadId,
        MultipartUpload: { Parts: completedParts },
      }),
    );

    const head = await client.send(
      new HeadObjectCommand({
        Bucket: config.s3Bucket,
        Key: safeKey,
      }),
    );
    return {
      key: safeKey,
      sha256,
      sizeBytes: body.length,
      partsUploaded: completedParts.length,
      verified: Number(head.ContentLength || 0) === body.length,
    };
  } catch (err) {
    await client
      .send(
        new AbortMultipartUploadCommand({
          Bucket: config.s3Bucket,
          Key: safeKey,
          UploadId: uploadId,
        }),
      )
      .catch(() => {});
    throw err;
  }
}

export type StagedMediaState =
  | 'staged'
  | 'container_created'
  | 'processing'
  | 'published'
  | 'ambiguous'
  | 'failed'
  | 'canceled'
  | 'deleted';

/**
 * Database-aware R2 staging deletion guard.
 * NEVER deletes staged media while a job is active, publishing status is ambiguous,
 * or Instagram publication lacks verified account/container/media IDs.
 */
export function shouldDeleteStagedMedia(record: {
  state: StagedMediaState;
  hasActiveJob: boolean;
  platformAccountId?: number | string | null;
  containerId?: string | null;
  mediaId?: string | null;
  verifiedPublishedAt?: string | null;
  explicitlyCanceledByAdmin?: boolean;
}): { allowed: boolean; reason: string } {
  if (record.hasActiveJob) {
    return { allowed: false, reason: 'Active job still references this staged object.' };
  }
  if (record.state === 'ambiguous' || record.state === 'processing' || record.state === 'container_created' || record.state === 'staged') {
    return { allowed: false, reason: `Staging state "${record.state}" is not terminal; retaining media.` };
  }
  if (record.state === 'failed') {
    return { allowed: false, reason: 'Failed publish retains staged media for retry or inspection.' };
  }
  if (record.state === 'canceled') {
    return record.explicitlyCanceledByAdmin
      ? { allowed: true, reason: 'Explicitly canceled by admin with no active job.' }
      : { allowed: false, reason: 'Canceled state requires explicit admin confirmation before delete.' };
  }
  if (record.state === 'published') {
    const confirmed =
      Boolean(record.platformAccountId) &&
      Boolean(record.containerId) &&
      Boolean(record.mediaId) &&
      Boolean(record.verifiedPublishedAt);
    return confirmed
      ? { allowed: true, reason: 'Publication verified with account, container, and media IDs.' }
      : { allowed: false, reason: 'Missing verified account/container/media ID confirmation; retaining media.' };
  }
  return { allowed: false, reason: `State "${record.state}" not eligible for deletion.` };
}
