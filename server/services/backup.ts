import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { S3Client, PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { ROOT_DIR, config, redactSecrets } from '../config.ts';
import { asDbClient, type DbClient } from '../db/client.ts';
import { nowIso } from '../db.ts';
import { getMediaStorageStatus, isObjectStorageConfigured, uploadBufferToObjectStorage } from './storage.ts';

export const BACKUPS_DIR = path.resolve(ROOT_DIR, '.backups');

/**
 * Complete inventory of all 33 SQLite operational tables.
 * The 5 tables synced via client-side Firestore SDK are marked syncedToFirestore: true;
 * the remaining 28 tables stay on SQLite (and are mapped in firebase-blueprint.json / migration tooling).
 */
export const OPERATIONAL_TABLE_INVENTORY: ReadonlyArray<{
  table: string;
  syncedToFirestore: boolean;
  containsSecretsOrTokens: boolean;
  category: string;
}> = [
  { table: 'schema_migrations', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'system' },
  { table: 'tenants', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'tenancy' },
  { table: 'tenant_members', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'tenancy' },
  { table: 'users', syncedToFirestore: false, containsSecretsOrTokens: true, category: 'auth' },
  { table: 'admin_credentials', syncedToFirestore: false, containsSecretsOrTokens: true, category: 'auth' },
  { table: 'oauth_nonces', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'auth' },
  { table: 'user_settings', syncedToFirestore: true, containsSecretsOrTokens: false, category: 'workspace' },
  { table: 'niches', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'workspace' },
  { table: 'channels', syncedToFirestore: true, containsSecretsOrTokens: false, category: 'workspace' },
  { table: 'platform_accounts', syncedToFirestore: false, containsSecretsOrTokens: true, category: 'oauth' },
  { table: 'trends', syncedToFirestore: true, containsSecretsOrTokens: false, category: 'content' },
  { table: 'content_projects', syncedToFirestore: true, containsSecretsOrTokens: false, category: 'content' },
  { table: 'published_posts', syncedToFirestore: true, containsSecretsOrTokens: false, category: 'publishing' },
  { table: 'publishing_jobs', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'publishing' },
  { table: 'media_assets', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'media' },
  { table: 'video_templates', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'media' },
  { table: 'video_episodes', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'media' },
  { table: 'voice_profiles', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'ai' },
  { table: 'ai_training_profiles', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'ai' },
  { table: 'training_examples', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'ai' },
  { table: 'knowledge_chunks', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'ai' },
  { table: 'model_providers_config', syncedToFirestore: false, containsSecretsOrTokens: true, category: 'ai' },
  { table: 'agent_runs', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'automation' },
  { table: 'agent_messages', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'automation' },
  { table: 'worker_devices', syncedToFirestore: false, containsSecretsOrTokens: true, category: 'automation' },
  { table: 'daily_reports', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'reporting' },
  { table: 'analytics_snapshots', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'reporting' },
  { table: 'notifications', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'observability' },
  { table: 'system_logs', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'observability' },
  { table: 'system_runtime_state', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'system' },
  { table: 'data_deletion_requests', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'compliance' },
  { table: 'audit_logs', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'observability' },
  { table: 'usage_ledger', syncedToFirestore: false, containsSecretsOrTokens: false, category: 'billing' },
];

export interface BackupManifest {
  backupId: string;
  createdAt: string;
  dbFile: string;
  dbSizeBytes: number;
  sha256: string;
  integrityOk: boolean;
  foreignKeyViolations: number;
  schemaMigrationsCount: number;
  tableCounts: Record<string, number>;
  appSecretSource: string;
  cloudStorageUploaded: boolean;
  cloudStorageKey?: string;
  cloudStorageNote?: string;
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function getBackupDir(customDir?: string): string {
  const dir = path.resolve(customDir || BACKUPS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safeTableCountMap(db: Database.Database): Record<string, number> {
  const counts: Record<string, number> = {};
  const existingTables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name),
  );
  for (const item of OPERATIONAL_TABLE_INVENTORY) {
    if (!existingTables.has(item.table)) continue;
    const row = db.prepare(`SELECT COUNT(*) as c FROM "${item.table}"`).get() as { c: number };
    counts[item.table] = Number(row.c || 0);
  }
  return counts;
}

async function tryUploadBackupToS3(
  backupFile: string,
  manifestFile: string,
  backupId: string,
): Promise<{ uploaded: boolean; key?: string; note: string }> {
  const status = getMediaStorageStatus();
  if (config.mediaStorageProvider !== 's3' || !status.ready) {
    return {
      uploaded: false,
      note: 'S3/R2 durable cloud backup not configured (set MEDIA_STORAGE_PROVIDER=s3 and S3_* secrets).',
    };
  }
  try {
    const client = new S3Client({
      region: config.s3Region,
      ...(config.s3Endpoint ? { endpoint: config.s3Endpoint } : {}),
      forcePathStyle: config.s3ForcePathStyle,
      credentials: {
        accessKeyId: config.s3AccessKeyId,
        secretAccessKey: config.s3SecretAccessKey,
      },
    });
    const dbKey = `backups/${backupId}/studio.db`;
    const manifestKey = `backups/${backupId}/manifest.json`;
    await client.send(
      new PutObjectCommand({
        Bucket: config.s3Bucket,
        Key: dbKey,
        Body: fs.createReadStream(backupFile),
        ContentType: 'application/x-sqlite3',
      }),
    );
    await client.send(
      new PutObjectCommand({
        Bucket: config.s3Bucket,
        Key: manifestKey,
        Body: fs.readFileSync(manifestFile),
        ContentType: 'application/json',
      }),
    );
    await client.send(new HeadObjectCommand({ Bucket: config.s3Bucket, Key: dbKey }));
    return { uploaded: true, key: dbKey, note: 'Uploaded and verified in configured S3/R2 bucket.' };
  } catch (err) {
    return { uploaded: false, note: `S3 backup upload failed: ${redactSecrets(err)}` };
  }
}

export async function createFullDatabaseBackup(
  db: Database.Database,
  options?: { backupDir?: string; label?: string; uploadToCloud?: boolean },
): Promise<BackupManifest> {
  const root = getBackupDir(options?.backupDir);
  const stamp = nowIso().replace(/[:.]/g, '-');
  const safeLabel = String(options?.label || 'snapshot').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32);
  const backupId = `${stamp}-${safeLabel}`;
  const slotDir = path.join(root, backupId);
  fs.mkdirSync(slotDir, { recursive: true });

  const dbFile = path.join(slotDir, 'studio.db');
  await db.backup(dbFile);

  const verifyDb = new Database(dbFile, { readonly: true });
  let integrityOk = false;
  let fkViolations = 0;
  let tableCounts: Record<string, number> = {};
  let migrationsCount = 0;
  try {
    const ic = verifyDb.pragma('integrity_check') as Array<{ integrity_check: string }>;
    integrityOk = ic.length === 1 && ic[0].integrity_check === 'ok';
    const fk = verifyDb.pragma('foreign_key_check') as unknown[];
    fkViolations = fk.length;
    tableCounts = safeTableCountMap(verifyDb);
    migrationsCount = tableCounts.schema_migrations || 0;
  } finally {
    verifyDb.close();
  }

  const stat = fs.statSync(dbFile);
  const sha256 = sha256File(dbFile);
  const manifest: BackupManifest = {
    backupId,
    createdAt: nowIso(),
    dbFile,
    dbSizeBytes: stat.size,
    sha256,
    integrityOk,
    foreignKeyViolations: fkViolations,
    schemaMigrationsCount: migrationsCount,
    tableCounts,
    appSecretSource: config.appSecretSource,
    cloudStorageUploaded: false,
    cloudStorageNote: 'Local snapshot only.',
  };

  const manifestFile = path.join(slotDir, 'manifest.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), { mode: 0o600 });

  if (options?.uploadToCloud !== false) {
    const cloud = await tryUploadBackupToS3(dbFile, manifestFile, backupId);
    manifest.cloudStorageUploaded = cloud.uploaded;
    if (cloud.key) manifest.cloudStorageKey = cloud.key;
    manifest.cloudStorageNote = cloud.note;
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  }

  return manifest;
}

export function verifyBackupSnapshot(backupFile: string, expectedSha256?: string): {
  ok: boolean;
  integrityCheck: string;
  foreignKeyViolations: number;
  sha256: string;
  checksumMatched: boolean;
  tableCounts: Record<string, number>;
} {
  const actualSha = sha256File(backupFile);
  const checksumMatched = expectedSha256 ? actualSha === expectedSha256 : true;
  const verifyDb = new Database(backupFile, { readonly: true });
  try {
    const ic = verifyDb.pragma('integrity_check') as Array<{ integrity_check: string }>;
    const integrityCheck = ic[0]?.integrity_check || 'unknown';
    const fk = verifyDb.pragma('foreign_key_check') as unknown[];
    const tableCounts = safeTableCountMap(verifyDb);
    return {
      ok: checksumMatched && integrityCheck === 'ok' && fk.length === 0,
      integrityCheck,
      foreignKeyViolations: fk.length,
      sha256: actualSha,
      checksumMatched,
      tableCounts,
    };
  } finally {
    verifyDb.close();
  }
}

export async function restoreDatabaseSnapshot(params: {
  backupFile: string;
  targetDbPath: string;
  expectedSha256?: string;
}): Promise<{ restored: boolean; safetyBackupPath?: string; tableCounts: Record<string, number> }> {
  const check = verifyBackupSnapshot(params.backupFile, params.expectedSha256);
  if (!check.ok) {
    throw new Error(
      `Backup verification failed (integrity=${check.integrityCheck}, fkViolations=${check.foreignKeyViolations}, checksumMatched=${check.checksumMatched}). Restore aborted.`,
    );
  }

  let safetyBackupPath: string | undefined;
  if (fs.existsSync(params.targetDbPath)) {
    safetyBackupPath = `${params.targetDbPath}.pre-restore-${Date.now()}.bak`;
    const cur = new Database(params.targetDbPath, { readonly: true });
    try {
      await cur.backup(safetyBackupPath);
    } finally {
      cur.close();
    }
  }

  fs.mkdirSync(path.dirname(params.targetDbPath), { recursive: true });
  // Remove stale WAL/SHM sidecars BEFORE swap so old frames cannot replay onto restored DB
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${params.targetDbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      fs.unlinkSync(sidecar);
    }
  }
  const tmpRestore = `${params.targetDbPath}.restoring-${process.pid}`;
  fs.copyFileSync(params.backupFile, tmpRestore);
  fs.renameSync(tmpRestore, params.targetDbPath);

  const postCheck = verifyBackupSnapshot(params.targetDbPath, check.sha256);
  if (!postCheck.ok) {
    throw new Error('Post-restore integrity verification failed.');
  }
  return { restored: true, safetyBackupPath, tableCounts: postCheck.tableCounts };
}

export async function backupDatabaseSnapshotToR2(
  db: Database.Database,
  options?: { backupDir?: string; label?: string },
): Promise<{
  ok: boolean;
  uploaded: boolean;
  configured: boolean;
  reason?: string;
  backupId: string;
  sha256: string;
  dbSizeBytes: number;
  dbKey?: string;
  manifestKey?: string;
  integrityOk: boolean;
  foreignKeyViolations: number;
}> {
  const manifest = await createFullDatabaseBackup(db, {
    backupDir: options?.backupDir,
    label: options?.label || 'r2-sync',
    uploadToCloud: false,
  });

  if (!isObjectStorageConfigured()) {
    return {
      ok: false,
      uploaded: false,
      configured: false,
      reason: 'R2/S3 object storage is not configured. Set MEDIA_STORAGE_PROVIDER=s3 and S3_* credentials to enable remote backups.',
      backupId: manifest.backupId,
      sha256: manifest.sha256,
      dbSizeBytes: manifest.dbSizeBytes,
      integrityOk: manifest.integrityOk,
      foreignKeyViolations: manifest.foreignKeyViolations,
    };
  }

  const dbKey = `backups/sqlite/${manifest.backupId}/studio.db`;
  const manifestKey = `backups/sqlite/${manifest.backupId}/manifest.json`;
  const dbBuffer = fs.readFileSync(manifest.dbFile);
  const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');

  const dbUpload = await uploadBufferToObjectStorage({
    key: dbKey,
    body: dbBuffer,
    contentType: 'application/x-sqlite3',
    metadata: { backup_id: manifest.backupId },
  });
  await uploadBufferToObjectStorage({
    key: manifestKey,
    body: manifestBuffer,
    contentType: 'application/json',
    metadata: { backup_id: manifest.backupId, db_sha256: manifest.sha256 },
  });

  const manifestFile = path.join(path.dirname(manifest.dbFile), 'manifest.json');
  manifest.cloudStorageUploaded = dbUpload.verified;
  manifest.cloudStorageKey = dbKey;
  manifest.cloudStorageNote = dbUpload.verified
    ? 'Uploaded and size-verified in configured R2/S3 bucket.'
    : 'Uploaded to R2/S3 bucket; size verification mismatch.';
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), { mode: 0o600 });

  return {
    ok: dbUpload.verified,
    uploaded: true,
    configured: true,
    backupId: manifest.backupId,
    sha256: manifest.sha256,
    dbSizeBytes: manifest.dbSizeBytes,
    dbKey,
    manifestKey,
    integrityOk: manifest.integrityOk,
    foreignKeyViolations: manifest.foreignKeyViolations,
  };
}

export async function verifyRoundTripRestore(params: {
  backupFile: string;
  stagingDir: string;
  expectedSha256?: string;
}): Promise<{ ok: boolean; stagingDbPath: string; sha256: string; tableCounts: Record<string, number> }> {
  const stagingDbPath = path.join(path.resolve(params.stagingDir), `restore-check-${Date.now()}.db`);
  const restored = await restoreDatabaseSnapshot({
    backupFile: params.backupFile,
    targetDbPath: stagingDbPath,
    expectedSha256: params.expectedSha256,
  });
  const check = verifyBackupSnapshot(stagingDbPath, params.expectedSha256);
  return {
    ok: restored.restored && check.ok,
    stagingDbPath,
    sha256: check.sha256,
    tableCounts: check.tableCounts,
  };
}

export function listBackupSnapshots(customDir?: string): BackupManifest[] {
  const root = path.resolve(customDir || BACKUPS_DIR);
  if (!fs.existsSync(root)) return [];
  const results: BackupManifest[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(root, entry.name, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BackupManifest;
      results.push(parsed);
    } catch {
      // skip unreadable manifest
    }
  }
  return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getWorkerAndQueueHealth(db: Database.Database) {
  const jobCountsRaw = db
    .prepare('SELECT status, COUNT(*) as c FROM publishing_jobs GROUP BY status')
    .all() as Array<{ status: string; c: number }>;
  const jobsByStatus: Record<string, number> = {};
  for (const row of jobCountsRaw) jobsByStatus[row.status] = Number(row.c);

  const orphanedQueuedCount = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM content_projects p
         WHERE p.status = 'queued'
           AND NOT EXISTS (
             SELECT 1 FROM publishing_jobs j
             WHERE j.content_id = p.id
               AND j.status IN ('pending', 'scheduled', 'running')
           )`,
      )
      .get() as { c: number }
  ).c;

  const expiredLeasesCount = (
    db
      .prepare(
        `SELECT COUNT(*) as c FROM publishing_jobs
         WHERE execution_target = 'local_worker'
           AND status = 'running'
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at < ?`,
      )
      .get(nowIso()) as { c: number }
  ).c;

  const workers = db
    .prepare("SELECT status, last_heartbeat_at FROM worker_devices WHERE status != 'revoked'")
    .all() as Array<{ status: string; last_heartbeat_at: string | null }>;
  const nowMs = Date.now();
  const onlineWorkers = workers.filter(
    (w) => w.last_heartbeat_at && nowMs - Date.parse(w.last_heartbeat_at) <= config.workerLeaseSeconds * 2 * 1000,
  ).length;

  const mediaStatus = getMediaStorageStatus();
  const persistenceSummary = {
    totalOperationalTables: OPERATIONAL_TABLE_INVENTORY.length,
    firestoreSyncedTables: OPERATIONAL_TABLE_INVENTORY.filter((t) => t.syncedToFirestore).length,
    sqliteOnlyTables: OPERATIONAL_TABLE_INVENTORY.filter((t) => !t.syncedToFirestore).length,
    appSecretSource: config.appSecretSource,
    appSecretWarning: config.appSecretWarning || null,
    appSecretEphemeral: config.appSecretEphemeral,
    mediaStorageProvider: mediaStatus.provider,
    mediaStorageConfigured: mediaStatus.ready,
    durableCloudDbVerified: false,
    durableCloudMediaVerified: false,
    note: 'SQLite runs on local disk until DATABASE_PATH points to durable storage or Cloud SQL migration is approved; S3/GCS cloud verification requires deployed bucket credentials.',
  };

  return {
    checkedAt: nowIso(),
    jobsByStatus,
    orphanedQueuedCount,
    expiredLeasesCount,
    totalWorkers: workers.length,
    onlineWorkers,
    persistence: persistenceSummary,
  };
}

export interface OrphanReconciliationItem {
  contentId: number;
  channelId: number;
  channelName: string;
  platform: string;
  scheduledPublishAt: string | null;
  scriptLength: number;
  hasRenderedVideo: boolean;
  hasStagedUrl: boolean;
  channelConnected: boolean;
  classification: 'manual_review_empty_script' | 'manual_review_past_due' | 'ready_unconnected_channel' | 'recoverable_render_job';
  actionTaken: string;
}

/**
 * Safely reconciles orphaned content_projects with status='queued' and zero active jobs.
 * Never deletes rows, never auto-publishes, and keeps incomplete/past-due drafts safely
 * marked for manual review (approval_status='pending_review', auto_publish=0).
 */
export function reconcileOrphanedQueuedVideos(
  db: Database.Database,
  options?: { dryRun?: boolean; ownerUid?: string },
): {
  dryRun: boolean;
  totalInspected: number;
  movedToManualReview: number;
  enqueuedRenderJobs: number;
  items: OrphanReconciliationItem[];
} {
  const dryRun = options?.dryRun !== false;
  const now = nowIso();
  const nowMs = Date.now();
  const params: unknown[] = [];
  let ownerClause = '';
  if (options?.ownerUid) {
    ownerClause = 'AND p.owner_uid = ?';
    params.push(options.ownerUid);
  }

  const rows = db
    .prepare(
      `SELECT p.id, p.owner_uid, p.channel_id, c.name as channel_name, c.platform,
              p.scheduled_publish_at, LENGTH(COALESCE(p.script, '')) as script_len,
              COALESCE(p.rendered_path, '') as rendered_path,
              COALESCE(p.staged_video_url, '') as staged_url,
              COALESCE(pa.connected, 0) as connected
       FROM content_projects p
       LEFT JOIN channels c ON c.id = p.channel_id
       LEFT JOIN platform_accounts pa ON pa.channel_id = p.channel_id AND pa.owner_uid = p.owner_uid
       WHERE p.status = 'queued'
         ${ownerClause}
         AND NOT EXISTS (
           SELECT 1 FROM publishing_jobs j
           WHERE j.content_id = p.id
             AND j.status IN ('pending', 'scheduled', 'running', 'published')
         )
       ORDER BY p.channel_id, p.scheduled_publish_at, p.id`,
    )
    .all(...params) as Array<{
    id: number;
    owner_uid: string;
    channel_id: number;
    channel_name: string | null;
    platform: string | null;
    scheduled_publish_at: string | null;
    script_len: number;
    rendered_path: string;
    staged_url: string;
    connected: number;
  }>;

  const items: OrphanReconciliationItem[] = [];
  let movedToManualReview = 0;
  let enqueuedRenderJobs = 0;

  const runPass = () => {
    for (const r of rows) {
      const hasScript = r.script_len > 0;
      const hasVideo = Boolean(r.rendered_path && r.rendered_path.trim());
      const hasStaged = Boolean(r.staged_url && r.staged_url.trim());
      const isPastDue = r.scheduled_publish_at ? Date.parse(r.scheduled_publish_at) < nowMs : false;
      const channelConnected = r.connected === 1;

      let classification: OrphanReconciliationItem['classification'];
      let actionTaken: string;

      if (!hasScript) {
        classification = isPastDue ? 'manual_review_past_due' : 'manual_review_empty_script';
        actionTaken = dryRun
          ? 'Would move to draft/pending_review with auto_publish=0 (missing script & asset; never auto-publish)'
          : 'Moved to draft/pending_review with auto_publish=0 (preserved scheduled_publish_at)';
        if (!dryRun) {
          db.prepare(
            `UPDATE content_projects
             SET status = 'draft', approval_status = 'pending_review', auto_publish = 0, updated_at = ?
             WHERE id = ? AND status = 'queued'`,
          ).run(now, r.id);
          movedToManualReview += 1;
        }
      } else if (hasVideo || hasStaged) {
        classification = 'ready_unconnected_channel';
        actionTaken = dryRun
          ? 'Would mark ready with auto_publish=0 for manual review'
          : 'Marked ready with auto_publish=0 for manual review';
        if (!dryRun) {
          db.prepare(
            `UPDATE content_projects
             SET status = 'ready', auto_publish = 0, updated_at = ?
             WHERE id = ? AND status = 'queued'`,
          ).run(now, r.id);
          movedToManualReview += 1;
        }
      } else {
        classification = 'recoverable_render_job';
        actionTaken = dryRun
          ? 'Would enqueue deterministic render job (no auto-publish)'
          : 'Enqueued deterministic render job (no auto-publish)';
        if (!dryRun) {
          const hash = crypto
            .createHash('sha256')
            .update(`${r.owner_uid}|${r.channel_id}|${r.id}|${r.platform || 'any'}|render|reconcile`)
            .digest('hex')
            .slice(0, 24);
          const idempotencyKey = `idk_render_${r.channel_id}_${r.id}_${hash}`;
          const ins = db
            .prepare(
              `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
               VALUES (?, ?, ?, 'render', 'pending', 'reconciled_render', 0, ?, ?, ?, ?)`,
            )
            .run(r.owner_uid, r.channel_id, r.id, r.scheduled_publish_at || null, idempotencyKey, now, now);
          if (ins.changes > 0) enqueuedRenderJobs += 1;
        }
      }

      items.push({
        contentId: r.id,
        channelId: r.channel_id,
        channelName: r.channel_name || `channel-${r.channel_id}`,
        platform: r.platform || 'unknown',
        scheduledPublishAt: r.scheduled_publish_at,
        scriptLength: r.script_len,
        hasRenderedVideo: hasVideo,
        hasStagedUrl: hasStaged,
        channelConnected,
        classification,
        actionTaken,
      });
    }
  };

  if (dryRun) {
    runPass();
  } else {
    db.transaction(runPass)();
  }

  return {
    dryRun,
    totalInspected: items.length,
    movedToManualReview,
    enqueuedRenderJobs,
    items,
  };
}

export async function getWorkerAndQueueHealthAsync(dbOrClient: Database.Database | DbClient) {
  const client = asDbClient(dbOrClient);
  const jobCountsRaw = await client.all<{ status: string; c: number | string }>(
    'SELECT status, COUNT(*) as c FROM publishing_jobs GROUP BY status',
  );
  const jobsByStatus: Record<string, number> = {};
  for (const row of jobCountsRaw) jobsByStatus[row.status] = Number(row.c || 0);

  const orphanedRow = await client.get<{ c: number | string }>(
    `SELECT COUNT(*) as c FROM content_projects p
     WHERE p.status = 'queued'
       AND NOT EXISTS (
         SELECT 1 FROM publishing_jobs j
         WHERE j.content_id = p.id
           AND j.status IN ('pending', 'scheduled', 'running')
       )`,
  );
  const orphanedQueuedCount = Number(orphanedRow?.c || 0);

  const expiredRow = await client.get<{ c: number | string }>(
    `SELECT COUNT(*) as c FROM publishing_jobs
     WHERE execution_target = 'local_worker'
       AND status = 'running'
       AND lease_expires_at IS NOT NULL
       AND lease_expires_at < ?`,
    [nowIso()],
  );
  const expiredLeasesCount = Number(expiredRow?.c || 0);

  const workers = await client.all<{ status: string; last_heartbeat_at: string | null }>(
    "SELECT status, last_heartbeat_at FROM worker_devices WHERE status != 'revoked'",
  );
  const nowMs = Date.now();
  const onlineWorkers = workers.filter(
    (w) => w.last_heartbeat_at && nowMs - Date.parse(w.last_heartbeat_at) <= config.workerLeaseSeconds * 2 * 1000,
  ).length;

  const mediaStatus = getMediaStorageStatus();
  const persistenceSummary = {
    totalOperationalTables: OPERATIONAL_TABLE_INVENTORY.length,
    firestoreSyncedTables: OPERATIONAL_TABLE_INVENTORY.filter((t) => t.syncedToFirestore).length,
    sqliteOnlyTables: OPERATIONAL_TABLE_INVENTORY.filter((t) => !t.syncedToFirestore).length,
    appSecretSource: config.appSecretSource,
    appSecretWarning: config.appSecretWarning || null,
    appSecretEphemeral: config.appSecretEphemeral,
    mediaStorageProvider: mediaStatus.provider,
    mediaStorageConfigured: mediaStatus.ready,
    durableCloudDbVerified: false,
    durableCloudMediaVerified: false,
    note: 'SQLite runs on local disk until DATABASE_PATH points to durable storage or Cloud SQL migration is approved; S3/GCS cloud verification requires deployed bucket credentials.',
  };

  return {
    checkedAt: nowIso(),
    jobsByStatus,
    orphanedQueuedCount,
    expiredLeasesCount,
    totalWorkers: workers.length,
    onlineWorkers,
    persistence: persistenceSummary,
  };
}

export async function reconcileOrphanedQueuedVideosAsync(
  dbOrClient: Database.Database | DbClient,
  options?: { dryRun?: boolean; ownerUid?: string },
): Promise<{
  dryRun: boolean;
  totalInspected: number;
  movedToManualReview: number;
  enqueuedRenderJobs: number;
  items: OrphanReconciliationItem[];
}> {
  const client = asDbClient(dbOrClient);
  const dryRun = options?.dryRun !== false;
  const now = nowIso();
  const nowMs = Date.now();
  const params: unknown[] = [];
  let ownerClause = '';
  if (options?.ownerUid) {
    ownerClause = 'AND p.owner_uid = ?';
    params.push(options.ownerUid);
  }

  const rows = await client.all<{
    id: number | string;
    owner_uid: string;
    channel_id: number | string;
    channel_name: string | null;
    platform: string | null;
    scheduled_publish_at: string | null;
    script_len: number | string;
    rendered_path: string;
    staged_url: string;
    connected: number | string;
  }>(
    `SELECT p.id, p.owner_uid, p.channel_id, c.name as channel_name, c.platform,
            p.scheduled_publish_at, LENGTH(COALESCE(p.script, '')) as script_len,
            COALESCE(p.rendered_path, '') as rendered_path,
            COALESCE(p.staged_video_url, '') as staged_url,
            COALESCE(pa.connected, 0) as connected
     FROM content_projects p
     LEFT JOIN channels c ON c.id = p.channel_id
     LEFT JOIN platform_accounts pa ON pa.channel_id = p.channel_id AND pa.owner_uid = p.owner_uid
     WHERE p.status = 'queued'
       ${ownerClause}
       AND NOT EXISTS (
         SELECT 1 FROM publishing_jobs j
         WHERE j.content_id = p.id
           AND j.status IN ('pending', 'scheduled', 'running', 'published')
       )
     ORDER BY p.channel_id, p.scheduled_publish_at, p.id`,
    params,
  );

  const items: OrphanReconciliationItem[] = [];
  let movedToManualReview = 0;
  let enqueuedRenderJobs = 0;

  const execute = async (tx: DbClient) => {
    for (const r of rows) {
      const contentId = Number(r.id);
      const channelId = Number(r.channel_id);
      const scriptLen = Number(r.script_len || 0);
      const hasScript = scriptLen > 0;
      const hasVideo = Boolean(r.rendered_path && r.rendered_path.trim());
      const hasStaged = Boolean(r.staged_url && r.staged_url.trim());
      const isPastDue = r.scheduled_publish_at ? Date.parse(r.scheduled_publish_at) < nowMs : false;
      const channelConnected = Number(r.connected || 0) === 1;

      let classification: OrphanReconciliationItem['classification'];
      let actionTaken: string;

      if (!hasScript) {
        classification = isPastDue ? 'manual_review_past_due' : 'manual_review_empty_script';
        actionTaken = dryRun
          ? 'Would move to draft/pending_review with auto_publish=0 (missing script & asset; never auto-publish)'
          : 'Moved to draft/pending_review with auto_publish=0 (preserved scheduled_publish_at)';
        if (!dryRun) {
          await tx.run(
            `UPDATE content_projects
             SET status = 'draft', approval_status = 'pending_review', auto_publish = 0, updated_at = ?
             WHERE id = ? AND status = 'queued'`,
            [now, contentId],
          );
          movedToManualReview += 1;
        }
      } else if (hasVideo || hasStaged) {
        classification = 'ready_unconnected_channel';
        actionTaken = dryRun
          ? 'Would mark ready with auto_publish=0 for manual review'
          : 'Marked ready with auto_publish=0 for manual review';
        if (!dryRun) {
          await tx.run(
            `UPDATE content_projects
             SET status = 'ready', auto_publish = 0, updated_at = ?
             WHERE id = ? AND status = 'queued'`,
            [now, contentId],
          );
          movedToManualReview += 1;
        }
      } else {
        classification = 'recoverable_render_job';
        actionTaken = dryRun
          ? 'Would enqueue deterministic render job (no auto-publish)'
          : 'Enqueued deterministic render job (no auto-publish)';
        if (!dryRun) {
          const hash = crypto
            .createHash('sha256')
            .update(`${r.owner_uid}|${channelId}|${contentId}|${r.platform || 'any'}|render|reconcile`)
            .digest('hex')
            .slice(0, 24);
          const idempotencyKey = `idk_render_${channelId}_${contentId}_${hash}`;
          const insertJobSql =
            tx.dialect === 'postgres'
              ? `INSERT INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
                 VALUES (?, ?, ?, 'render', 'pending', 'reconciled_render', 0, ?, ?, ?, ?)
                 ON CONFLICT DO NOTHING`
              : `INSERT OR IGNORE INTO publishing_jobs (owner_uid, channel_id, content_id, job_type, status, stage, progress, scheduled_at, idempotency_key, created_at, updated_at)
                 VALUES (?, ?, ?, 'render', 'pending', 'reconciled_render', 0, ?, ?, ?, ?)`;
          const ins = await tx.run(insertJobSql, [
            r.owner_uid,
            channelId,
            contentId,
            r.scheduled_publish_at || null,
            idempotencyKey,
            now,
            now,
          ]);
          if (ins.changes > 0) enqueuedRenderJobs += 1;
        }
      }

      items.push({
        contentId,
        channelId,
        channelName: r.channel_name || `channel-${channelId}`,
        platform: r.platform || 'unknown',
        scheduledPublishAt: r.scheduled_publish_at,
        scriptLength: scriptLen,
        hasRenderedVideo: hasVideo,
        hasStagedUrl: hasStaged,
        channelConnected,
        classification,
        actionTaken,
      });
    }
  };

  if (dryRun) {
    await execute(client);
  } else {
    await client.transaction(execute);
  }

  return {
    dryRun,
    totalInspected: items.length,
    movedToManualReview,
    enqueuedRenderJobs,
    items,
  };
}
