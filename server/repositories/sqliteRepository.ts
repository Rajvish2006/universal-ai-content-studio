import type Database from 'better-sqlite3';
import { config } from '../config.ts';
import {
  MAPPING_BY_TABLE,
  SQLITE_TO_FIRESTORE_MAPPINGS,
  type BackendCapabilities,
  type DataBackendMode,
  type WorkspaceEntityRecord,
  type WorkspaceRepository,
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

export function buildBackendCapabilities(requestedMode: DataBackendMode): BackendCapabilities {
  return {
    requestedMode,
    effectiveServerBackend: 'sqlite',
    adminSdkIamAvailable: false,
    clientSdkFirestoreSupported: requestedMode === 'dual' || requestedMode === 'firestore',
    starterTierNotice:
      'Starter Tier project confirmed: Express backend persistence remains on SQLite because privileged firebase-admin Firestore/Storage IAM is unavailable. Only explicitly supported browser Client SDK workflows may sync with Firestore.',
    firestoreDatabaseId: config.firestoreDatabaseId,
    storageBucket: config.firebaseStorageBucket,
    totalMappedTables: SQLITE_TO_FIRESTORE_MAPPINGS.length,
    clientEligibleTables: SQLITE_TO_FIRESTORE_MAPPINGS
      .filter((m) => m.clientSdkSyncEligible)
      .map((m) => m.table),
    adminOnlyTables: SQLITE_TO_FIRESTORE_MAPPINGS
      .filter((m) => m.accessTier === 'admin_only')
      .map((m) => m.table),
    serverOnlyTables: SQLITE_TO_FIRESTORE_MAPPINGS
      .filter((m) => m.accessTier === 'server_only')
      .map((m) => m.table),
  };
}

export class SqliteWorkspaceRepository implements WorkspaceRepository {
  readonly mode: DataBackendMode;
  private readonly db: Database.Database;

  constructor(db: Database.Database, mode: DataBackendMode = 'sqlite') {
    this.db = db;
    this.mode = mode;
  }

  getCapabilities(): BackendCapabilities {
    return buildBackendCapabilities(this.mode);
  }

  listTableNames(): string[] {
    return (
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
  }

  countByTable(table: string): number {
    if (!MAPPING_BY_TABLE.has(table)) {
      throw new Error(`Unmapped table rejected by repository: ${table}`);
    }
    const row = this.db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number };
    return Number(row.c || 0);
  }

  listByOwner(table: string, ownerUid: string, limit = 100): WorkspaceEntityRecord[] {
    const mapping = MAPPING_BY_TABLE.get(table);
    if (!mapping) {
      throw new Error(`Unmapped table rejected by repository: ${table}`);
    }
    if (mapping.accessTier === 'server_only') {
      throw new Error(`Refusing to read server-only table "${table}" via workspace repository.`);
    }
    if (!OWNER_SCOPED_TABLES.has(table)) {
      throw new Error(`Table "${table}" does not support generic owner-scoped listing.`);
    }
    const safeLimit = Math.min(500, Math.max(1, Math.floor(Number(limit) || 100)));
    const rows = this.db
      .prepare(`SELECT * FROM "${table}" WHERE owner_uid = ? LIMIT ?`)
      .all(ownerUid, safeLimit) as WorkspaceEntityRecord[];
    return rows.map((row) => {
      const sanitized: WorkspaceEntityRecord = { ...row };
      for (const excluded of mapping.excludedFields) {
        delete sanitized[excluded];
      }
      return sanitized;
    });
  }
}
