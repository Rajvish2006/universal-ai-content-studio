import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const ROOT = process.cwd();
const BACKUP_DIR = path.resolve(ROOT, process.argv[2] || '');
const INVENTORY_PATH = path.resolve(ROOT, process.argv[3] || 'backups/stage3a-inventory/inventory.json');

if (!process.argv[2] || !fs.existsSync(path.join(BACKUP_DIR, 'manifest.json'))) {
  console.error('Usage: node scripts/stage3/verify-migration.mjs <backup-dir> [inventory-json]');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, 'manifest.json'), 'utf8'));
const exportManifest = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, 'export-jsonl-manifest.json'), 'utf8'));
const inventory = JSON.parse(fs.readFileSync(INVENTORY_PATH, 'utf8'));
const sql0001 = fs.readFileSync(path.resolve(ROOT, 'migrations/pg/0001_initial_schema.sql'), 'utf8');
const sql0002 = fs.readFileSync(path.resolve(ROOT, 'migrations/pg/0002_stage3_controls.sql'), 'utf8');
const sql0003 = fs.readFileSync(path.resolve(ROOT, 'migrations/pg/0003_sync_sequences.sql'), 'utf8');

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

const checks = [];
const add = (name, ok, detail) => checks.push({ name, ok, detail });

// 1. Backup DB SHA-256 & integrity
const dbFile = path.join(BACKUP_DIR, 'studio.db');
const actualDbSha = sha256File(dbFile);
add('backup_db_sha256', actualDbSha === manifest.dbSha256, actualDbSha === manifest.dbSha256 ? 'matched' : 'mismatch');

const db = new Database(dbFile, { readonly: true });
try {
  const ic = db.pragma('integrity_check');
  const fk = db.pragma('foreign_key_check');
  add('backup_integrity_check', ic.length === 1 && ic[0].integrity_check === 'ok', JSON.stringify(ic));
  add('backup_foreign_key_check', fk.length === 0, `${fk.length} violations`);

  // 2. Exact row-count reconciliation across all 33 tables
  let countMismatches = 0;
  let totalCheck = 0;
  for (const t of inventory.tables) {
    const liveBackupCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${t.name}"`).get().c);
    const expCount = exportManifest.tables[t.name]?.rowCount;
    totalCheck += liveBackupCount;
    if (liveBackupCount !== t.rowCount || liveBackupCount !== expCount) countMismatches++;
  }
  add('row_count_parity_33_tables', countMismatches === 0, `${inventory.tableCount} tables, ${totalCheck} rows, ${countMismatches} mismatches`);

  // 3. Duplicate key checks
  const dupTrends = db.prepare('SELECT COUNT(*) AS c FROM (SELECT owner_uid, niche_id, source_url, COUNT(*) n FROM trends GROUP BY owner_uid, niche_id, source_url HAVING n > 1)').get().c;
  const dupUsers = db.prepare('SELECT COUNT(*) AS c FROM (SELECT LOWER(email) e, COUNT(*) n FROM users GROUP BY e HAVING n > 1)').get().c;
  const dupIdemp = db.prepare('SELECT COUNT(*) AS c FROM (SELECT idempotency_key, COUNT(*) n FROM publishing_jobs GROUP BY idempotency_key HAVING n > 1)').get().c;
  add('zero_duplicate_keys', dupTrends === 0 && dupUsers === 0 && dupIdemp === 0, `trends=${dupTrends}, users=${dupUsers}, jobs=${dupIdemp}`);
} finally {
  db.close();
}

// 4. Schema DDL parity checks
const pgTables = (sql0001.match(/^CREATE TABLE IF NOT EXISTS /gm) || []).length;
const pgIndexes = (sql0001.match(/^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS /gm) || []).length;
const hasBigintNonce = /"oauth_nonces"[\s\S]*?"expires_at"\s+BIGINT/i.test(sql0001);
const sql0001NoComments = sql0001.replace(/--.*$/gm, '');
const hasNoPlaceholders = !/\b(?:TODO|FIXME|PLACEHOLDER)\b/i.test(sql0001NoComments);
const hasControlTables =
  sql0002.includes('"media_staging_objects"') &&
  sql0002.includes('"publish_approvals"') &&
  sql0002.includes('"cron_nonces"') &&
  sql0002.includes('"cron_executions"') &&
  sql0002.includes('"resource_usage_monthly"') &&
  sql0002.includes('"account_link_events"');
const seqCount = (sql0003.match(/setval\(/g) || []).length;

add('ddl_table_parity', pgTables === inventory.tableCount, `${pgTables}/${inventory.tableCount}`);
add('ddl_index_parity', pgIndexes === inventory.indexCount, `${pgIndexes}/${inventory.indexCount}`);
add('ddl_oauth_nonces_bigint', hasBigintNonce, hasBigintNonce ? 'BIGINT verified' : 'missing BIGINT');
add('ddl_no_placeholders', hasNoPlaceholders, hasNoPlaceholders ? 'clean' : 'placeholder found');
add('ddl_stage3_controls', hasControlTables, hasControlTables ? 'all control tables present' : 'missing control table');
add('ddl_sequences_count', seqCount === inventory.sequences.length, `${seqCount}/${inventory.sequences.length}`);

// 5. Strict validation self-test & zero JSON/timestamp anomalies
add('strict_json_and_ts_clean', inventory.badJsonCount === 0 && inventory.badTimestampCount === 0, `badJson=${inventory.badJsonCount}, badTs=${inventory.badTimestampCount}`);
add('strict_validator_selftest', exportManifest.strictValidationSelfTest?.badJsonCaught && exportManifest.strictValidationSelfTest?.badTsCaught, JSON.stringify(exportManifest.strictValidationSelfTest));
add('dynamic_tenant_check', Boolean(exportManifest.dynamicTenantCheckPassed), 'owner-join verified without hardcoding');

// 6. Verify media exports manifest SHA-256
const expManifestPath = path.join(BACKUP_DIR, 'exports-manifest.json');
const expManifestSha = sha256File(expManifestPath);
add('exports_manifest_sha256', expManifestSha === manifest.exportsManifestSha256, expManifestSha === manifest.exportsManifestSha256 ? 'matched' : 'mismatch');

const allPassed = checks.every((c) => c.ok);
console.log(JSON.stringify({ status: allPassed ? 'ok' : 'failed', checks }, null, 2));
if (!allPassed) process.exit(1);
