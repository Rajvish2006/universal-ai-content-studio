#!/usr/bin/env node
/**
 * Stage 3D Read-Only Cutover Preflight Gate
 * Checks every prerequisite before flipping DATA_BACKEND=postgres or connecting Neon/R2.
 * NEVER prints secret values, NEVER writes to any database, NEVER connects to remote clouds.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const ROOT = process.cwd();
const dbPathArg = process.argv.find((a) => a.startsWith('--db='));
const DB_PATH = dbPathArg ? path.resolve(dbPathArg.slice(5)) : path.join(ROOT, 'data', 'studio.db');
const BACKUP_MANIFEST = path.join(ROOT, 'backups', 'stage3a-latest', 'manifest.json');
const APP_SECRET_FILE = path.join(ROOT, 'data', '.app_secret');

const checks = [];
function addCheck(id, status, category, detail) {
  checks.push({ id, status, category, detail });
}

// 1. Safe env var presence (never prints values)
const requiredForCloud = [
  'DATABASE_URL',
  'DATABASE_URL_DIRECT',
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'CRON_SIGNING_KEY_CURRENT',
  'CRON_SIGNING_KEY_ID',
];
const missingEnv = requiredForCloud.filter((k) => !process.env[k] || !String(process.env[k]).trim());
addCheck(
  'cloud_env_vars',
  missingEnv.length === 0 ? 'PASS' : 'BLOCKED',
  'secrets',
  missingEnv.length === 0
    ? 'All required Neon/R2/Cron environment variables are set.'
    : `Missing ${missingEnv.length} required env var(s): ${missingEnv.join(', ')}`,
);

const dataBackend = String(process.env.DATA_BACKEND || 'sqlite').trim().toLowerCase();
addCheck(
  'data_backend_mode',
  dataBackend === 'sqlite' ? 'PASS' : 'WARN',
  'runtime',
  `DATA_BACKEND is currently "${dataBackend}". Keep "sqlite" until all legacy sync db.prepare() calls are converted and Neon verification passes.`,
);

// 2. APP_SECRET persistence check (never prints secret)
const hasEnvSecret = Boolean(process.env.APP_SECRET && process.env.APP_SECRET.trim().length >= 32);
let secretFileStatus = 'missing';
if (fs.existsSync(APP_SECRET_FILE)) {
  const stat = fs.statSync(APP_SECRET_FILE);
  const mode = (stat.mode & 0o777).toString(8);
  secretFileStatus = `exists (bytes=${stat.size}, mode=${mode})`;
}
addCheck(
  'app_secret_persistence',
  hasEnvSecret || fs.existsSync(APP_SECRET_FILE) ? (hasEnvSecret ? 'PASS' : 'WARN') : 'BLOCKED',
  'secrets',
  hasEnvSecret
    ? 'APP_SECRET is provided via environment variable (length >= 32).'
    : `APP_SECRET env var is unset; local file ${APP_SECRET_FILE} is ${secretFileStatus}. Set APP_SECRET in cloud secret manager and back it up off-container before migrating OAuth tokens.`,
);

// 3. Verified SQLite backup check
if (fs.existsSync(BACKUP_MANIFEST)) {
  try {
    const manifest = JSON.parse(fs.readFileSync(BACKUP_MANIFEST, 'utf8'));
    const backupFile = manifest.dbFile
      ? path.resolve(ROOT, manifest.dbFile)
      : path.resolve(path.dirname(BACKUP_MANIFEST), manifest.backupFile || 'studio.db');
    const expectedSha = manifest.dbSha256 || manifest.sha256;
    if (fs.existsSync(backupFile) && expectedSha) {
      const actualSha = crypto.createHash('sha256').update(fs.readFileSync(backupFile)).digest('hex');
      const matched = actualSha === expectedSha;
      addCheck(
        'backup_integrity',
        matched ? 'PASS' : 'BLOCKED',
        'backup',
        matched
          ? `Verified Stage 3A backup matches SHA-256 ${actualSha.slice(0, 12)}... (${manifest.totalRows} rows, ${manifest.mediaFileCount} media files)`
          : `Backup SHA-256 mismatch! Expected ${String(expectedSha).slice(0, 12)}..., got ${actualSha.slice(0, 12)}...`,
      );
    } else {
      addCheck('backup_integrity', 'BLOCKED', 'backup', 'Backup file or dbSha256 missing from stage3a-latest/manifest.json.');
    }
  } catch (err) {
    addCheck('backup_integrity', 'BLOCKED', 'backup', `Failed reading backup manifest: ${err instanceof Error ? err.message : String(err)}`);
  }
} else {
  addCheck('backup_integrity', 'BLOCKED', 'backup', 'No backups/stage3a-latest/manifest.json found. Run scripts/stage3/backup-sqlite.mjs first.');
}

// 4. Migration SQL artifacts check
const pgDir = path.join(ROOT, 'migrations', 'pg');
const requiredSql = ['0001_initial_schema.sql', '0002_stage3_controls.sql', '0003_sync_sequences.sql'];
const missingSql = requiredSql.filter((f) => !fs.existsSync(path.join(pgDir, f)));
addCheck(
  'pg_migrations_present',
  missingSql.length === 0 ? 'PASS' : 'BLOCKED',
  'schema',
  missingSql.length === 0 ? 'All 3 PostgreSQL migration files are present.' : `Missing SQL files: ${missingSql.join(', ')}`,
);

// 5. Read-only live SQLite anomaly check
if (fs.existsSync(DB_PATH)) {
  const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  try {
    const emptyTenantChannels = db
      .prepare("SELECT id, name, platform, owner_uid FROM channels WHERE tenant_id = '' OR tenant_id IS NULL")
      .all();
    const autoApproveReviewChannels = db
      .prepare(
        `SELECT id, name, platform, owner_uid, agent_auto_approve, publishing_mode, approval_required
         FROM channels
         WHERE agent_auto_approve = 1 AND COALESCE(publishing_mode, 'review') = 'review'`,
      )
      .all();
    const pendingJobs = db
      .prepare("SELECT COUNT(*) AS count FROM publishing_jobs WHERE status IN ('pending','queued','running','scheduled')")
      .get();

    addCheck(
      'channel_tenant_anomalies',
      emptyTenantChannels.length === 0 ? 'PASS' : 'BLOCKED',
      'data_integrity',
      emptyTenantChannels.length === 0
        ? 'No channels have empty tenant_id.'
        : `${emptyTenantChannels.length} channel(s) have empty tenant_id (${emptyTenantChannels.map((c) => `#${c.id} ${c.name}`).join(', ')}). Run repair-channel-anomalies.mjs in dry-run and approve before migration.`,
    );
    addCheck(
      'channel_auto_approve_anomalies',
      autoApproveReviewChannels.length === 0 ? 'PASS' : 'BLOCKED',
      'security',
      autoApproveReviewChannels.length === 0
        ? 'No Review Mode channels have agent_auto_approve = 1.'
        : `${autoApproveReviewChannels.length} Review Mode channel(s) still have agent_auto_approve = 1 (${autoApproveReviewChannels.map((c) => `#${c.id} ${c.name}`).join(', ')}).`,
    );
    addCheck(
      'active_queue_snapshot',
      'PASS',
      'queue',
      `${Number(pendingJobs?.count || 0)} active/queued publishing job(s) currently in SQLite.`,
    );
  } finally {
    db.close();
  }
} else {
  addCheck('sqlite_db_present', 'BLOCKED', 'data_integrity', `Database file not found at ${DB_PATH}`);
}

// 6. Count remaining legacy synchronous better-sqlite3 calls in server/
const serverFilesToScan = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.ts') && !full.includes(`${path.sep}db${path.sep}client.ts`)) {
      serverFilesToScan.push(full);
    }
  }
}
walk(path.join(ROOT, 'server'));
let syncCallCount = 0;
const syncCallFiles = [];
for (const file of serverFilesToScan) {
  const txt = fs.readFileSync(file, 'utf8');
  const matches = txt.match(/\b(?:db|database)\s*\.\s*(?:prepare|exec|transaction)\s*\(/g);
  if (matches && matches.length > 0) {
    syncCallCount += matches.length;
    syncCallFiles.push({ file: path.relative(ROOT, file), count: matches.length });
  }
}
syncCallFiles.sort((a, b) => b.count - a.count);
addCheck(
  'async_db_adapter_cutover',
  syncCallCount === 0 ? 'PASS' : 'BLOCKED',
  'code_readiness',
  syncCallCount === 0
    ? 'Zero legacy synchronous db.prepare/exec/transaction calls remain.'
    : `${syncCallCount} synchronous SQLite calls remain across ${syncCallFiles.length} file(s); top: ${syncCallFiles.slice(0, 5).map((f) => `${f.file} (${f.count})`).join(', ')}. Complete async DbClient conversion before setting DATA_BACKEND=postgres.`,
);

const blocked = checks.filter((c) => c.status === 'BLOCKED');
const report = {
  stage: '3D_PREFLIGHT',
  generatedAt: new Date().toISOString(),
  databasePath: DB_PATH,
  readyForLiveCutover: blocked.length === 0,
  blockedCount: blocked.length,
  checks,
};

console.log(JSON.stringify(report, null, 2));
if (process.argv.includes('--strict') && blocked.length > 0) {
  process.exit(1);
}
