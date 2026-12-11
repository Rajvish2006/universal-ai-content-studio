import crypto from 'node:crypto';
import path from 'node:path';
import { config } from './config.ts';

function deriveEncryptionKey(): Buffer {
  const raw = crypto.hkdfSync(
    'sha256',
    Buffer.from(config.appSecret, 'utf8'),
    Buffer.from('universal-ai-content-studio-tokens-v1', 'utf8'),
    Buffer.from('aes-256-gcm', 'utf8'),
    32,
  );
  return Buffer.from(raw);
}

export function encryptJson(payload: unknown): string {
  const key = deriveEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: encrypted.toString('base64url'),
  });
}

export function decryptJson<T = Record<string, unknown>>(ciphertext: string | null): T | null {
  if (!ciphertext) return null;
  const parsed = JSON.parse(ciphertext) as { v?: number; iv?: string; tag?: string; ct?: string };
  if (parsed.v !== 1 || !parsed.iv || !parsed.tag || !parsed.ct) {
    throw new Error('Stored token payload has an unsupported or corrupted envelope');
  }
  const key = deriveEncryptionKey();
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(parsed.iv, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(parsed.ct, 'base64url')),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString('utf8')) as T;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export interface OAuthStatePayload {
  platform: 'youtube' | 'instagram';
  authMethod?: 'instagram' | 'facebook';
  channelId: number;
  ownerUid: string;
  nonce: string;
  redirectUri: string;
  exp: number;
}

export function signOAuthState(payload: Omit<OAuthStatePayload, 'nonce' | 'exp'>): {
  state: string;
  nonce: string;
  exp: number;
} {
  const nonce = crypto.randomBytes(16).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + 600; // 10 minutes
  const full: OAuthStatePayload = { ...payload, nonce, exp };
  const body = Buffer.from(JSON.stringify(full), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', config.appSecret).update(body).digest('base64url');
  return { state: `${body}.${sig}`, nonce, exp };
}

export function verifyOAuthState(state: string, expectedPlatform: 'youtube' | 'instagram'): OAuthStatePayload {
  const parts = state.split('.', 2);
  if (parts.length !== 2) {
    throw new Error('OAuth state token is malformed');
  }
  const [body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', config.appSecret).update(body).digest('base64url');
  if (!timingSafeEqualStr(sig, expectedSig)) {
    throw new Error('OAuth state signature verification failed');
  }
  const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as OAuthStatePayload;
  if (
    decoded.platform !== expectedPlatform ||
    !decoded.ownerUid ||
    !Number.isInteger(decoded.channelId) ||
    !decoded.nonce ||
    !decoded.exp ||
    decoded.exp < Math.floor(Date.now() / 1000)
  ) {
    throw new Error('OAuth state is expired or invalid for this platform');
  }
  return decoded;
}

export function resolveSafePath(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Access denied: path escapes confined studio directory');
  }
  return resolvedTarget;
}

export function assertSafeExternalHttpUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only HTTP/HTTPS external URLs are permitted');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.startsWith('169.254.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    throw new Error('Private or loopback network hosts are blocked');
  }
  return parsed;
}
