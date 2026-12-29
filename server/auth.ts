import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import type Database from 'better-sqlite3';
import { config, firebaseConfig } from './config.ts';
import { nowIso } from './db.ts';
import { resolveTenantContext, type TenantContext, type TenantRbacRole } from './services/tenant.ts';

export const BOOTSTRAPPED_ADMIN_EMAIL = 'vraj56630@gmail.com';
export const STUDIO_ADMIN_UID = 'studio_admin';
export type UserRole = 'admin' | 'creator' | 'viewer' | 'user';
export type AuthType = 'firebase' | 'admin_password' | 'client_password' | 'worker_token';

export interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  name: string;
  role?: UserRole;
  authType?: AuthType;
  authProvider?: string;
}

export interface AuthenticatedWorker {
  deviceId: string;
  tenantId: string;
  ownerUid: string;
  workerUid: string;
  deviceName: string;
}

export interface AuthedRequest extends Request {
  authUser?: VerifiedFirebaseUser;
  tenantContext?: TenantContext;
  workerAuth?: AuthenticatedWorker;
}

export type TokenVerifier = (idToken: string) => Promise<VerifiedFirebaseUser>;

export function hashWorkerToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function hashPassword(password: string): string {
  if (typeof password !== 'string' || password.length < 8) {
    throw new Error('Password must be at least 8 characters long.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!password || !storedHash || !storedHash.startsWith('scrypt$')) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, hexDigest] = parts;
  if (!salt || !hexDigest) return false;
  try {
    const expected = Buffer.from(hexDigest, 'hex');
    const actual = crypto.scryptSync(password, salt, 64);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function verifySecretTextEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export interface StudioSessionTokenPayload {
  sub: string;
  email: string;
  name: string;
  role: UserRole;
  auth_type: 'admin_password' | 'client_password';
  tv: number;
  exp: number;
}

export function signStudioSessionToken(
  payload: Omit<StudioSessionTokenPayload, 'exp'>,
  ttlSeconds = 60 * 60 * 24,
): string {
  const fullPayload: StudioSessionTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', config.appSecret).update(encoded).digest('base64url');
  return `sts1.${encoded}.${sig}`;
}

export function verifyStudioSessionToken(token: string): StudioSessionTokenPayload {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'sts1') {
    throw new Error('Invalid Studio session token format.');
  }
  const [, encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', config.appSecret).update(encoded).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('Studio session signature invalid.');
  }
  const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as StudioSessionTokenPayload;
  if (!parsed || !parsed.sub || !parsed.email || !parsed.exp) {
    throw new Error('Studio session payload invalid.');
  }
  if (parsed.exp <= Math.floor(Date.now() / 1000)) {
    throw new Error('Studio session expired. Please sign in again.');
  }
  return parsed;
}

export interface MediaAccessTokenPayload {
  uid: string;
  cid: number;
  chid: number;
  kind: 'video' | 'thumbnail';
  exp: number;
}

export function signMediaAccessToken(
  payload: Omit<MediaAccessTokenPayload, 'exp'>,
  ttlSeconds = 600,
): string {
  const fullPayload: MediaAccessTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', config.appSecret).update(`media:${encoded}`).digest('base64url');
  return `mt1.${encoded}.${sig}`;
}

export function verifyMediaAccessToken(
  token: string,
  expected: { channelId: number; contentId: number; kind: 'video' | 'thumbnail' },
): MediaAccessTokenPayload {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== 'mt1') {
    throw new Error('Invalid media access token format.');
  }
  const [, encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', config.appSecret).update(`media:${encoded}`).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('Media access token signature invalid.');
  }
  const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as MediaAccessTokenPayload;
  if (
    !parsed ||
    typeof parsed.uid !== 'string' ||
    !parsed.uid ||
    parsed.chid !== expected.channelId ||
    parsed.cid !== expected.contentId ||
    parsed.kind !== expected.kind
  ) {
    throw new Error('Media access token scope mismatch.');
  }
  if (!parsed.exp || parsed.exp <= Math.floor(Date.now() / 1000)) {
    throw new Error('Media access token expired.');
  }
  return parsed;
}

function getFirebaseAdminAuth() {
  if (!firebaseConfig.projectId) {
    throw new Error('Firebase projectId is not configured in firebase-applet-config.json');
  }
  const app = getApps().length
    ? getApp()
    : initializeApp({ projectId: firebaseConfig.projectId });
  return getAuth(app);
}

export const defaultFirebaseTokenVerifier: TokenVerifier = async (idToken: string) => {
  const auth = getFirebaseAdminAuth();
  const decoded = await auth.verifyIdToken(idToken);
  if (!decoded.uid) {
    throw new Error('Verified Firebase token missing uid claim');
  }
  const signInProvider = String(
    (decoded as { firebase?: { sign_in_provider?: string } }).firebase?.sign_in_provider || 'firebase',
  ).slice(0, 60);
  return {
    uid: decoded.uid,
    email: String(decoded.email || '').toLowerCase(),
    emailVerified: Boolean(decoded.email_verified),
    name: String(decoded.name || decoded.email || '').slice(0, 120),
    authProvider: signInProvider,
  };
};

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    return token.length > 0 ? token : null;
  }
  return null;
}

export function isAdminUser(db: Database.Database, authUser?: VerifiedFirebaseUser | null): boolean {
  if (!authUser) return false;
  if (authUser.authType === 'admin_password') return true;
  if (authUser.role === 'admin') return true;
  const email = (authUser.email || '').trim().toLowerCase();
  if (authUser.emailVerified && email === BOOTSTRAPPED_ADMIN_EMAIL) {
    return true;
  }
  if (authUser.emailVerified && config.adminEmail && email === config.adminEmail) {
    return true;
  }
  const row = db
    .prepare('SELECT role, active FROM users WHERE uid = ?')
    .get(authUser.uid) as { role: string; active: number } | undefined;
  return Boolean(row && row.active === 1 && row.role === 'admin');
}

export function requireAdminMiddleware(db: Database.Database) {
  return function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
    if (!isAdminUser(db, req.authUser)) {
      return res.status(403).json({ detail: 'Administrator privileges are required for this action.' });
    }
    return next();
  };
}

export function requireTenantRoleMiddleware(minimum: TenantRbacRole) {
  const weights: Record<TenantRbacRole, number> = {
    'Super Admin': 100,
    'Tenant Admin': 80,
    'Channel Manager': 60,
    Editor: 50,
    Creator: 40,
    Viewer: 10,
    Worker: 20,
  };
  return function requireTenantRole(req: AuthedRequest, res: Response, next: NextFunction) {
    const ctx = req.tenantContext;
    if (!ctx) {
      return res.status(401).json({ detail: 'Tenant context is not initialized.' });
    }
    if (ctx.role === 'Worker' && minimum !== 'Worker') {
      return res.status(403).json({ detail: 'Worker identities may only access /v1/worker endpoints.' });
    }
    if ((weights[ctx.role] || 0) < (weights[minimum] || 0)) {
      return res.status(403).json({ detail: `Role "${ctx.role}" does not have "${minimum}" permission.` });
    }
    return next();
  };
}

export function createWorkerAuthMiddleware(
  db: Database.Database,
  verifyToken: TokenVerifier = defaultFirebaseTokenVerifier,
) {
  return async function requireWorkerAuth(req: AuthedRequest, res: Response, next: NextFunction) {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ detail: 'Worker Bearer token is required.' });
    }

    // Mode 1: Dedicated Worker Device Token (wkt_<deviceId>.<secret>)
    if (token.startsWith('wkt_')) {
      const tokenHash = hashWorkerToken(token);
      const device = db
        .prepare("SELECT id, tenant_id, owner_uid, worker_uid, device_name, status FROM worker_devices WHERE token_hash = ? LIMIT 1")
        .get(tokenHash) as
        | { id: string; tenant_id: string; owner_uid: string; worker_uid: string; device_name: string; status: string }
        | undefined;
      if (!device || device.status === 'revoked') {
        return res.status(401).json({ detail: 'Worker device token invalid or revoked.' });
      }
      req.workerAuth = {
        deviceId: device.id,
        tenantId: device.tenant_id,
        ownerUid: device.owner_uid,
        workerUid: device.worker_uid || `worker:${device.id}`,
        deviceName: device.device_name,
      };
      return next();
    }

    // Mode 2: Dedicated Firebase Worker ID Token (email/password or custom Firebase Auth worker identity)
    try {
      const user = await verifyToken(token);
      const requestedDeviceId = String(req.headers['x-worker-device-id'] || req.body?.worker_id || '').trim();
      const device = requestedDeviceId
        ? (db
            .prepare(
              `SELECT id, tenant_id, owner_uid, worker_uid, device_name, status
               FROM worker_devices
               WHERE id = ? AND (worker_uid = ? OR owner_uid = ?)
               LIMIT 1`,
            )
            .get(requestedDeviceId, user.uid, user.uid) as
            | { id: string; tenant_id: string; owner_uid: string; worker_uid: string; device_name: string; status: string }
            | undefined)
        : (db
            .prepare(
              `SELECT id, tenant_id, owner_uid, worker_uid, device_name, status
               FROM worker_devices
               WHERE (worker_uid = ? OR owner_uid = ?) AND status != 'revoked'
               ORDER BY created_at DESC LIMIT 1`,
            )
            .get(user.uid, user.uid) as
            | { id: string; tenant_id: string; owner_uid: string; worker_uid: string; device_name: string; status: string }
            | undefined);

      if (!device || device.status === 'revoked') {
        return res.status(403).json({
          detail: 'Authenticated Firebase identity is not linked to an active worker device. Register the Windows worker first.',
        });
      }

      // Verify RBAC role allows worker execution
      const member = db
        .prepare('SELECT role, active FROM tenant_members WHERE tenant_id = ? AND uid = ? LIMIT 1')
        .get(device.tenant_id, user.uid) as { role: string; active: number } | undefined;
      if (member && member.active !== 1) {
        return res.status(403).json({ detail: 'Worker membership is suspended in this tenant.' });
      }

      req.authUser = user;
      req.workerAuth = {
        deviceId: device.id,
        tenantId: device.tenant_id,
        ownerUid: device.owner_uid,
        workerUid: user.uid,
        deviceName: device.device_name,
      };
      return next();
    } catch {
      return res.status(401).json({ detail: 'Worker Firebase token expired or invalid.' });
    }
  };
}

export function createAuthMiddleware(
  db: Database.Database,
  verifyToken: TokenVerifier = defaultFirebaseTokenVerifier,
) {
  return async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ detail: 'Authorization Bearer token is required' });
    }

    const requestedTenantId =
      typeof req.headers['x-tenant-id'] === 'string'
        ? req.headers['x-tenant-id'].trim()
        : typeof req.query?.tenant_id === 'string'
          ? req.query.tenant_id.trim()
          : undefined;

    // 0. Worker device tokens may never access human /api/* routes
    if (token.startsWith('wkt_')) {
      const tokenHash = hashWorkerToken(token);
      const device = db
        .prepare("SELECT id, status FROM worker_devices WHERE token_hash = ? LIMIT 1")
        .get(tokenHash) as { id: string; status: string } | undefined;
      if (device && device.status !== 'revoked') {
        return res.status(403).json({ detail: 'Worker identities may only access /v1/worker endpoints.' });
      }
      return res.status(401).json({ detail: 'Worker device token invalid or revoked.' });
    }

    // 1. Server-signed Admin or Client Password session token
    if (token.startsWith('sts1.')) {
      try {
        const payload = verifyStudioSessionToken(token);
        if (payload.auth_type === 'admin_password') {
          if (config.adminPasscode) {
            const expectedEmail =
              config.adminEmail ||
              (
                db.prepare('SELECT email FROM admin_credentials WHERE id = 1').get() as
                  | { email: string }
                  | undefined
              )?.email ||
              'admin@contentos.in';
            if (payload.email.toLowerCase() !== expectedEmail.toLowerCase()) {
              return res.status(401).json({ detail: 'Admin session invalidated. Please sign in again.' });
            }
          } else {
            const cred = db
              .prepare('SELECT email, display_name, token_version FROM admin_credentials WHERE id = 1')
              .get() as { email: string; display_name: string; token_version: number } | undefined;
            if (!cred || cred.token_version !== payload.tv || cred.email.toLowerCase() !== payload.email.toLowerCase()) {
              return res.status(401).json({ detail: 'Admin session expired or rotated. Please sign in again.' });
            }
          }
          req.authUser = {
            uid: payload.sub,
            email: payload.email.toLowerCase(),
            emailVerified: true,
            name: payload.name || 'Studio Administrator',
            role: 'admin',
            authType: 'admin_password',
          };
          req.tenantContext = resolveTenantContext(db, req.authUser, requestedTenantId);
          return next();
        }

        if (payload.auth_type === 'client_password') {
          const userRow = db
            .prepare(
              'SELECT uid, email, email_verified, display_name, role, active, password_hash, token_version FROM users WHERE uid = ?',
            )
            .get(payload.sub) as
            | {
                uid: string;
                email: string;
                email_verified: number;
                display_name: string;
                role: UserRole;
                active: number;
                password_hash: string;
                token_version: number;
              }
            | undefined;

          if (!userRow || !userRow.password_hash || userRow.token_version !== payload.tv) {
            return res.status(401).json({ detail: 'Login session expired or password was reset. Please sign in again.' });
          }
          if (userRow.active !== 1) {
            return res.status(403).json({ detail: 'This account has been suspended by an administrator.' });
          }
          req.authUser = {
            uid: userRow.uid,
            email: userRow.email.toLowerCase(),
            emailVerified: Boolean(userRow.email_verified),
            name: userRow.display_name || userRow.email,
            role: userRow.role || 'user',
            authType: 'client_password',
          };
          req.tenantContext = resolveTenantContext(db, req.authUser, requestedTenantId);
          if (req.tenantContext.role === 'Worker') {
            return res.status(403).json({ detail: 'Worker identities may only call /v1/worker endpoints.' });
          }
          return next();
        }

        return res.status(401).json({ detail: 'Unsupported session type.' });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid Studio session token';
        return res.status(401).json({ detail: msg });
      }
    }

    // 2. Firebase ID token verification
    try {
      const user = await verifyToken(token);
      const existing = db
        .prepare('SELECT role, active FROM users WHERE uid = ?')
        .get(user.uid) as { role: UserRole; active: number } | undefined;
      if (existing && existing.active !== 1) {
        return res.status(403).json({ detail: 'This account has been suspended by an administrator.' });
      }

      const emailLower = user.email.toLowerCase();
      const isBootstrapAdmin =
        user.emailVerified &&
        (emailLower === BOOTSTRAPPED_ADMIN_EMAIL || (Boolean(config.adminEmail) && emailLower === config.adminEmail));
      const resolvedRole: UserRole =
        existing?.role === 'admin' || isBootstrapAdmin ? 'admin' : existing?.role || user.role || 'user';

      const now = nowIso();
      const resolvedAuthProvider = String(user.authProvider || 'firebase').slice(0, 60);
      db.prepare(
        `INSERT INTO users (uid, email, email_verified, display_name, role, active, auth_provider, created_at, updated_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           email = excluded.email,
           email_verified = excluded.email_verified,
           display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE users.display_name END,
           role = CASE WHEN ? = 1 THEN 'admin' ELSE users.role END,
           auth_provider = CASE
             WHEN excluded.auth_provider != 'firebase' THEN excluded.auth_provider
             WHEN users.auth_provider != '' THEN users.auth_provider
             ELSE 'firebase'
           END,
           updated_at = excluded.updated_at,
           last_login_at = excluded.last_login_at`,
      ).run(
        user.uid,
        emailLower,
        user.emailVerified ? 1 : 0,
        user.name,
        resolvedRole,
        resolvedAuthProvider,
        now,
        now,
        now,
        isBootstrapAdmin ? 1 : 0,
      );

      req.authUser = {
        ...user,
        email: emailLower,
        role: resolvedRole,
        authType: 'firebase',
        authProvider: resolvedAuthProvider,
      };
      req.tenantContext = resolveTenantContext(db, req.authUser, requestedTenantId);
      if (req.tenantContext.role === 'Worker') {
        return res.status(403).json({ detail: 'Worker identities may only call /v1/worker endpoints.' });
      }
      return next();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid Firebase ID token';
      const isExpired = /expired/i.test(msg);
      return res.status(401).json({
        detail: isExpired
          ? 'Firebase session expired. Please refresh or sign in again.'
          : 'Invalid or unverified authentication token.',
      });
    }
  };
}
