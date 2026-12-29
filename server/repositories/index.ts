import type Database from 'better-sqlite3';
import { config } from '../config.ts';
import { SqliteWorkspaceRepository, buildBackendCapabilities } from './sqliteRepository.ts';
import type { DataBackendMode, WorkspaceRepository } from './types.ts';

export * from './types.ts';
export { SqliteWorkspaceRepository, buildBackendCapabilities } from './sqliteRepository.ts';
export { PostgresWorkspaceRepository, buildPostgresCapabilities } from './postgresRepository.ts';

export function resolveDataBackendMode(raw?: string): DataBackendMode {
  const normalized = String(raw ?? config.dataBackend ?? 'sqlite').trim().toLowerCase();
  if (normalized === 'dual' || normalized === 'firestore' || normalized === 'postgres') {
    return normalized;
  }
  return 'sqlite';
}

/**
 * Creates the server-side workspace repository.
 * Defaults strictly to SQLite until DATA_BACKEND=postgres is explicitly cut over in Stage 4.
 */
export function createWorkspaceRepository(
  db: Database.Database,
  overrideMode?: DataBackendMode,
): WorkspaceRepository {
  const mode = resolveDataBackendMode(overrideMode);
  return new SqliteWorkspaceRepository(db, mode);
}
