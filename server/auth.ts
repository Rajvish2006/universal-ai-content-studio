import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import type Database from 'better-sqlite3';
import { firebaseConfig } from './config.ts';
import { nowIso } from './db.ts';

export interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  name: string;
}

export interface AuthedRequest extends Request {
  authUser?: VerifiedFirebaseUser;
}

export type TokenVerifier = (idToken: string) => Promise<VerifiedFirebaseUser>;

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
  return {
    uid: decoded.uid,
    email: String(decoded.email || '').toLowerCase(),
    emailVerified: Boolean(decoded.email_verified),
    name: String(decoded.name || decoded.email || '').slice(0, 120),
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

export function createAuthMiddleware(
  db: Database.Database,
  verifyToken: TokenVerifier = defaultFirebaseTokenVerifier,
) {
  return async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ detail: 'Authorization Bearer Firebase ID token is required' });
    }
    try {
      const user = await verifyToken(token);
      const now = nowIso();
      db.prepare(
        `INSERT INTO users (uid, email, email_verified, display_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           email = excluded.email,
           email_verified = excluded.email_verified,
           display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE users.display_name END,
           updated_at = excluded.updated_at`,
      ).run(user.uid, user.email, user.emailVerified ? 1 : 0, user.name, now, now);

      req.authUser = user;
      return next();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid Firebase ID token';
      const isExpired = /expired/i.test(msg);
      return res.status(401).json({
        detail: isExpired
          ? 'Firebase session expired. Please refresh or sign in again.'
          : 'Invalid or unverified Firebase authentication token.',
      });
    }
  };
}
