import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { validateExternalUrlSync } from './urlValidation.ts';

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

function assertRealPathInsideBase(resolvedBase: string, resolvedTarget: string): void {
  const realBase = fs.existsSync(resolvedBase) ? fs.realpathSync(resolvedBase) : resolvedBase;
  const cmpBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase;

  // Walk upward to the deepest existing path component so new output filenames
  // cannot be placed beneath a symlink pointing outside the confined root.
  let probe = resolvedTarget;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = fs.existsSync(probe) ? fs.realpathSync(probe) : resolvedTarget;
  const cmpProbe = process.platform === 'win32' ? realProbe.toLowerCase() : realProbe;
  if (cmpProbe !== cmpBase && !cmpProbe.startsWith(cmpBase + path.sep)) {
    throw new Error('Access denied: path escapes confined studio directory');
  }
}

function containsEncodedTraversal(raw: string): boolean {
  let current = raw;
  for (let i = 0; i < 3; i++) {
    let decoded = current;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (decoded === current) break;
    const segments = decoded.replace(/\\/g, '/').split('/').filter(Boolean);
    if (decoded.includes('\0') || segments.includes('..')) {
      return true;
    }
    current = decoded;
  }
  return false;
}

export function resolveSafePath(baseDir: string, targetPath: string): string {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    throw new Error('Access denied: path escapes confined studio directory');
  }
  if (containsEncodedTraversal(targetPath)) {
    throw new Error('Access denied: path escapes confined studio directory');
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const cmpBase = process.platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase;
  const cmpTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  if (cmpTarget !== cmpBase && !cmpTarget.startsWith(cmpBase + path.sep)) {
    throw new Error('Access denied: path escapes confined studio directory');
  }
  assertRealPathInsideBase(resolvedBase, resolvedTarget);
  return resolvedTarget;
}

export function resolveConfinedStudioFile(
  baseDir: string,
  rawPath: string,
  options?: { expectedOwnerUid?: string },
): string {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error('Access denied: path escapes confined studio directory');
  }

  const trimmed = rawPath.trim();
  if (containsEncodedTraversal(trimmed)) {
    throw new Error('Access denied: path escapes confined studio directory');
  }
  const normalizedSlashes = trimmed.replace(/\\/g, '/');
  const rawSegments = normalizedSlashes.split('/').filter(Boolean);
  if (rawSegments.includes('..')) {
    throw new Error('Access denied: path escapes confined studio directory');
  }

  const assertOwnerSegment = (resolvedCandidate: string) => {
    if (!options?.expectedOwnerUid) return;
    const safeUid = options.expectedOwnerUid.replace(/[^a-zA-Z0-9_-]/g, '_');
    const rel = path.relative(path.resolve(baseDir), resolvedCandidate);
    const relSegments = rel.split(path.sep).filter(Boolean);
    if (relSegments.length < 2 || relSegments[0] !== safeUid) {
      throw new Error('Access denied: path escapes confined studio directory');
    }
  };

  try {
    const direct = resolveSafePath(baseDir, trimmed);
    assertOwnerSegment(direct);
    return direct;
  } catch (err) {
    // Re-anchor legitimate studio paths restored from a different container root or OS
    // only when they carry the canonical /data/<baseKind>/<ownerUid>/... structure.
    const resolvedBase = path.resolve(baseDir);
    const resolvedTrimmed = path.resolve(trimmed);
    const cmpBase = process.platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase;
    const cmpTrimmed = process.platform === 'win32' ? resolvedTrimmed.toLowerCase() : resolvedTrimmed;
    // Never fall back to re-anchoring if the path was already inside baseDir and failed
    // owner or symlink validation.
    if (cmpTrimmed === cmpBase || cmpTrimmed.startsWith(cmpBase + path.sep)) {
      throw err instanceof Error ? err : new Error('Access denied: path escapes confined studio directory');
    }

    const baseKind = path.basename(resolvedBase).toLowerCase();
    let suffixSegments: string[] | null = null;
    for (let i = rawSegments.length - 1; i >= 1; i--) {
      if (rawSegments[i].toLowerCase() === baseKind && rawSegments[i - 1].toLowerCase() === 'data') {
        suffixSegments = rawSegments.slice(i + 1);
        break;
      }
    }
    if (!suffixSegments || suffixSegments.length < 2) {
      throw new Error('Access denied: path escapes confined studio directory');
    }
    if (options?.expectedOwnerUid) {
      const safeUid = options.expectedOwnerUid.replace(/[^a-zA-Z0-9_-]/g, '_');
      if (suffixSegments[0] !== safeUid) {
        throw new Error('Access denied: path escapes confined studio directory');
      }
    }
    const candidate = path.join(resolvedBase, ...suffixSegments);
    const resolved = resolveSafePath(baseDir, candidate);
    assertOwnerSegment(resolved);
    return resolved;
  }
}

export function assertSafeExternalHttpUrl(rawUrl: string): URL {
  return validateExternalUrlSync(rawUrl, {
    allowLoopback: false,
    allowPrivate: false,
    label: 'External URL',
  });
}

export {
  isBlockedIpAddress,
  parseNormalizedIpv4,
  safeFetchExternalUrl,
  validateExternalUrlWithDns as assertSafeExternalHttpUrlWithDns,
  type DnsLookupFn,
} from './urlValidation.ts';
