import type Database from 'better-sqlite3';
import { config } from '../config.ts';
import { SqliteWorkspaceRepository, buildBackendCapabilities } from './sqliteRepository.ts';
import type { DataBackendMode, WorkspaceRepository } from './types.ts';

export * from './types.ts';
export { SqliteWorkspaceRepository, buildBackendCapabilities } from './sqliteRepository.ts';

export function resolveDataBackendMode(raw?: string): DataBackendMode {
  const normalized = String(raw ?? config.dataBackend ?? 'sqlite').trim().toLowerCase();
  if (normalized === 'dual' || normalized === 'firestore') {
    return normalized;
  }
  return 'sqlite';
}

/**
 * Creates the server-side workspace repository.
 * On Google AI Studio Starter Tier (no IAM for firebase-admin Firestore/Storage),
 * server persistence stays strictly on SQLite even when DATA_BACKEND=dual|firestore;
 * getCapabilities() reports the exact boundary truthfully.
 */
export function createWorkspaceRepository(
  db: Database.Database,
  overrideMode?: DataBackendMode,
): WorkspaceRepository {
  const mode = resolveDataBackendMode(overrideMode);
  return new SqliteWorkspaceRepository(db, mode);
}
