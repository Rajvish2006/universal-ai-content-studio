import fs from 'node:fs';
import { GoogleGenAI } from '@google/genai';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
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

export async function stageVideoToGeminiDefaultFiles(params: {
  filePath: string;
  displayName: string;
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
    throw Object.assign(new Error(`Gemini Files staging failed: ${redactSecrets(err)}`), { status: 502 });
  }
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
