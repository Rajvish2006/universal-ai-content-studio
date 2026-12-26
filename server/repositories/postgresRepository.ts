import { config } from '../config.ts';
import type { DbClient } from '../db/client.ts';
import {
  MAPPING_BY_TABLE,
  SQLITE_TO_FIRESTORE_MAPPINGS,
  type BackendCapabilities,
  type DataBackendMode,
  type WorkspaceEntityRecord,
} from './types.ts';

const OWNER_SCOPED_TABLES = new Set([
  'user_settings',
  'niches',
  'channels',
  'trends',
  'content_projects',
  'video_episodes',
  'video_templates',
  'media_assets',
  'publishing_jobs',
  'published_posts',
  'analytics_snapshots',
  'ai_training_profiles',
  'training_examples',
  'knowledge_chunks',
  'model_providers_config',
  'voice_profiles',
  'agent_runs',
  'agent_messages',
  'worker_devices',
  'daily_reports',
  'usage_ledger',
  'notifications',
]);

export function buildPostgresCapabilities(requestedMode: DataBackendMode = 'postgres'): BackendCapabilities {
  return {
    requestedMode,
    effectiveServerBackend: 'postgres',
    adminSdkIamAvailable: false,
    clientSdkFirestoreSupported: false, // Neon is authoritative transactional DB; no dual-write to Firestore
    starterTierNotice:
      'Neon PostgreSQL Free Tier configured as authoritative server database (no Firestore dual-write). Firebase remains strictly for Authentication.',
    firestoreDatabaseId: config.firestoreDatabaseId,
    storageBucket: config.firebaseStorageBucket,
    totalMappedTables: SQLITE_TO_FIRESTORE_MAPPINGS.length,
    clientEligibleTables: SQLITE_TO_FIRESTORE_MAPPINGS.filter((m) => m.clientSdkSyncEligible).map((m) => m.table),
    adminOnlyTables: SQLITE_TO_FIRESTORE_MAPPINGS.filter((m) => m.accessTier === 'admin_only').map((m) => m.table),
    serverOnlyTables: SQLITE_TO_FIRESTORE_MAPPINGS.filter((m) => m.accessTier === 'server_only').map((m) => m.table),
  };
}

/**
 * Async PostgreSQL repository enforcing strict table allowlisting,
 * owner scoping, and server-only secret table isolation.
 */
export class PostgresWorkspaceRepository {
  readonly mode: DataBackendMode = 'postgres';
  private readonly db: DbClient;

  constructor(db: DbClient) {
    this.db = db;
  }

  getCapabilities(): BackendCapabilities {
    return buildPostgresCapabilities(this.mode);
  }

  async listTableNames(): Promise<string[]> {
    const rows = await this.db.all<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
    );
    return rows.map((r) => r.table_name);
  }

  async countByTable(table: string): Promise<number> {
    if (!MAPPING_BY_TABLE.has(table)) {
      throw new Error(`Unmapped table rejected by Postgres repository: ${table}`);
    }
    const row = await this.db.get<{ c: string | number }>(`SELECT COUNT(*)::int AS c FROM "${table}"`);
    return Number(row?.c || 0);
  }

  async listByOwner(table: string, ownerUid: string, limit = 100): Promise<WorkspaceEntityRecord[]> {
    const mapping = MAPPING_BY_TABLE.get(table);
    if (!mapping) {
      throw new Error(`Unmapped table rejected by Postgres repository: ${table}`);
    }
    if (mapping.accessTier === 'server_only') {
      throw new Error(`Refusing to read server-only table "${table}" via workspace repository.`);
    }
    if (!OWNER_SCOPED_TABLES.has(table)) {
      throw new Error(`Table "${table}" does not support generic owner-scoped listing.`);
    }
    const safeLimit = Math.min(500, Math.max(1, Math.floor(Number(limit) || 100)));
    const rows = await this.db.all<WorkspaceEntityRecord>(
      `SELECT * FROM "${table}" WHERE owner_uid = ? LIMIT ?`,
      [ownerUid, safeLimit],
    );
    return rows.map((row) => {
      const sanitized: WorkspaceEntityRecord = { ...row };
      for (const excluded of mapping.excludedFields) {
        delete sanitized[excluded];
      }
      return sanitized;
    });
  }
}
