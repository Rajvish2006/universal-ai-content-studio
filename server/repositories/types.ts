export type DataBackendMode = 'sqlite' | 'dual' | 'firestore' | 'postgres';

export type CollectionAccessTier = 'client_owned' | 'admin_only' | 'server_only';

export interface TableFirestoreMapping {
  table: string;
  collection: string;
  accessTier: CollectionAccessTier;
  clientSdkSyncEligible: boolean;
  excludedFields: readonly string[];
  deterministicIdPrefix: string;
  parentCollection?: string;
}

export interface BackendCapabilities {
  requestedMode: DataBackendMode;
  effectiveServerBackend: 'sqlite' | 'postgres';
  adminSdkIamAvailable: false;
  clientSdkFirestoreSupported: boolean;
  starterTierNotice: string;
  firestoreDatabaseId: string;
  storageBucket: string;
  totalMappedTables: number;
  clientEligibleTables: string[];
  adminOnlyTables: string[];
  serverOnlyTables: string[];
}

export interface WorkspaceEntityRecord {
  id: number | string;
  cloud_id?: string | null;
  owner_uid?: string | null;
  [key: string]: unknown;
}

export interface WorkspaceRepository {
  readonly mode: DataBackendMode;
  getCapabilities(): BackendCapabilities;
  listByOwner(table: string, ownerUid: string, limit?: number): WorkspaceEntityRecord[];
  countByTable(table: string): number;
  listTableNames(): string[];
}

/**
 * Canonical 33-table SQLite -> Firestore mapping shared across repositories and migration scripts.
 * Never place secrets, password hashes, OAuth ciphertexts, or worker token hashes into client-readable collections.
 */
export const SQLITE_TO_FIRESTORE_MAPPINGS: readonly TableFirestoreMapping[] = [
  {
    table: 'tenants',
    collection: 'tenants',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'tenant',
  },
  {
    table: 'tenant_members',
    collection: 'tenantMembers',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'tmember',
  },
  {
    table: 'users',
    collection: 'users',
    accessTier: 'client_owned',
    clientSdkSyncEligible: true,
    excludedFields: ['password_hash', 'token_version', 'notes'],
    deterministicIdPrefix: 'user',
  },
  {
    table: 'admin_credentials',
    collection: 'adminCredentials',
    accessTier: 'server_only',
    clientSdkSyncEligible: false,
    excludedFields: ['password_hash', 'token_version'],
    deterministicIdPrefix: 'admincred',
  },
  {
    table: 'oauth_nonces',
    collection: 'oauthNonces',
    accessTier: 'server_only',
    clientSdkSyncEligible: false,
    excludedFields: ['nonce'],
    deterministicIdPrefix: 'nonce',
  },
  {
    table: 'user_settings',
    collection: 'userSettings',
    accessTier: 'client_owned',
    clientSdkSyncEligible: true,
    excludedFields: [],
    deterministicIdPrefix: 'settings',
  },
  {
    table: 'niches',
    collection: 'niches',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'niche',
  },
  {
    table: 'channels',
    collection: 'channels',
    accessTier: 'client_owned',
    clientSdkSyncEligible: true,
    excludedFields: [],
    deterministicIdPrefix: 'channel',
  },
  {
    table: 'platform_accounts',
    collection: 'channelCredentials',
    accessTier: 'server_only',
    clientSdkSyncEligible: false,
    excludedFields: ['token_ciphertext', 'account_id'],
    deterministicIdPrefix: 'cred',
  },
  {
    table: 'trends',
    collection: 'trends',
    accessTier: 'client_owned',
    clientSdkSyncEligible: true,
    excludedFields: [],
    deterministicIdPrefix: 'trend',
  },
  {
    table: 'content_projects',
    collection: 'contentDrafts',
    accessTier: 'client_owned',
    clientSdkSyncEligible: true,
    excludedFields: [],
    deterministicIdPrefix: 'draft',
  },
  {
    table: 'video_episodes',
    collection: 'videoEpisodes',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'episode',
  },
  {
    table: 'video_templates',
    collection: 'videoTemplates',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'template',
  },
  {
    table: 'media_assets',
    collection: 'assets',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'asset',
  },
  {
    table: 'publishing_jobs',
    collection: 'publishJobs',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: ['lease_token'],
    deterministicIdPrefix: 'job',
  },
  {
    table: 'published_posts',
    collection: 'publishedPosts',
    accessTier: 'client_owned',
    clientSdkSyncEligible: true,
    excludedFields: [],
    deterministicIdPrefix: 'post',
  },
  {
    table: 'analytics_snapshots',
    collection: 'analyticsDaily',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'analytics',
  },
  {
    table: 'ai_training_profiles',
    collection: 'trainingProfiles',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'tprofile',
  },
  {
    table: 'training_examples',
    collection: 'trainingExamples',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'texample',
  },
  {
    table: 'knowledge_chunks',
    collection: 'knowledgeChunks',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'kchunk',
  },
  {
    table: 'model_providers_config',
    collection: 'modelProviders',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: ['api_key', 'secret', 'token'],
    deterministicIdPrefix: 'mprovider',
  },
  {
    table: 'voice_profiles',
    collection: 'voiceProfiles',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'vprofile',
  },
  {
    table: 'agent_runs',
    collection: 'agentRuns',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'agentrun',
  },
  {
    table: 'agent_messages',
    collection: 'agentRuns/{runId}/messages',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'agentmsg',
    parentCollection: 'agentRuns',
  },
  {
    table: 'worker_devices',
    collection: 'workerDevices',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: ['token_hash'],
    deterministicIdPrefix: 'worker',
  },
  {
    table: 'daily_reports',
    collection: 'dailyReports',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'report',
  },
  {
    table: 'usage_ledger',
    collection: 'usageLedger',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'usage',
  },
  {
    table: 'notifications',
    collection: 'notifications',
    accessTier: 'client_owned',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'notif',
  },
  {
    table: 'audit_logs',
    collection: 'auditLogs',
    accessTier: 'admin_only',
    clientSdkSyncEligible: false,
    excludedFields: ['ip_address'],
    deterministicIdPrefix: 'audit',
  },
  {
    table: 'system_logs',
    collection: 'systemLogs',
    accessTier: 'admin_only',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'syslog',
  },
  {
    table: 'system_runtime_state',
    collection: 'systemState',
    accessTier: 'server_only',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'sysstate',
  },
  {
    table: 'data_deletion_requests',
    collection: 'dataDeletionRequests',
    accessTier: 'server_only',
    clientSdkSyncEligible: false,
    excludedFields: ['signed_request_hash'],
    deterministicIdPrefix: 'delreq',
  },
  {
    table: 'schema_migrations',
    collection: 'schemaMigrations',
    accessTier: 'server_only',
    clientSdkSyncEligible: false,
    excludedFields: [],
    deterministicIdPrefix: 'mig',
  },
];

export const MAPPING_BY_TABLE: ReadonlyMap<string, TableFirestoreMapping> = new Map(
  SQLITE_TO_FIRESTORE_MAPPINGS.map((m) => [m.table, m]),
);

export const FORBIDDEN_CLIENT_FIELDS: ReadonlySet<string> = new Set([
  'password_hash',
  'passwordHash',
  'token_ciphertext',
  'tokenCiphertext',
  'token_hash',
  'tokenHash',
  'lease_token',
  'leaseToken',
  'token_version',
  'tokenVersion',
  'signed_request_hash',
  'api_key',
  'apiKey',
  'client_secret',
  'refresh_token',
  'access_token',
]);

export function sanitizeFirestoreId(raw: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 128);
  return cleaned || 'doc';
}

export function buildDeterministicDocId(table: string, row: Record<string, unknown>, fallbackIndex: number): string {
  const mapping = MAPPING_BY_TABLE.get(table);
  const prefix = mapping?.deterministicIdPrefix || table;
  if (table === 'tenant_members' && row.tenant_id && row.uid) {
    return sanitizeFirestoreId(`${String(row.tenant_id)}_${String(row.uid)}`);
  }
  if (table === 'user_settings' && row.owner_uid) {
    return sanitizeFirestoreId(String(row.owner_uid));
  }
  if (table === 'users' && row.uid) {
    return sanitizeFirestoreId(String(row.uid));
  }
  if (table === 'schema_migrations' && row.version !== undefined && row.version !== null) {
    return sanitizeFirestoreId(`v_${String(row.version)}`);
  }
  const cloudId = typeof row.cloud_id === 'string' ? row.cloud_id.trim() : '';
  if (cloudId && /^[a-zA-Z0-9_-]{1,128}$/.test(cloudId)) {
    return cloudId;
  }
  const primaryVal = row.id ?? row.uid ?? row.version ?? row.confirmation_code ?? row.nonce ?? fallbackIndex;
  return sanitizeFirestoreId(`${prefix}_${String(primaryVal)}`);
}
