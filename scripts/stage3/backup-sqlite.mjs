import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const ROOT = process.cwd();
const DB_PATH = path.resolve(ROOT, process.env.STAGE3_DB_PATH || 'data/studio.db');
const EXPORTS_DIR = path.resolve(ROOT, 'data/exports');
const ASSETS_DIR = path.resolve(ROOT, 'data/assets');
const OUT_DIR = path.resolve(ROOT, process.argv[2] || `backups/stage3a-${new Date().toISOString().replace(/[:.]/g, '-')}`);

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...listFilesRecursive(full));
    else if (entry.isFile()) results.push(full);
  }
  return results.sort();
}

function collectTableCounts(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  const counts = {};
  let total = 0;
  for (const t of tables) {
    const c = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${t.name}"`).get().c);
    counts[t.name] = c;
    total += c;
  }
  return { counts, total, tableCount: tables.length };
}

fs.mkdirSync(OUT_DIR, { recursive: true, mode: 0o700 });

const backupDbFile = path.join(OUT_DIR, 'studio.db');
const walStatBefore = fs.existsSync(`${DB_PATH}-wal`) ? fs.statSync(`${DB_PATH}-wal`).size : 0;

// Attempt safe WAL checkpoint (flushes WAL frames without altering any row data)
let checkpointResult = null;
let checkpointMode = 'skipped_readonly';
try {
  const rwDb = new Database(DB_PATH, { readonly: false, fileMustExist: true });
  try {
    rwDb.pragma('busy_timeout = 5000');
    checkpointResult = rwDb.pragma('wal_checkpoint(TRUNCATE)');
    checkpointMode = 'wal_checkpoint_truncate';
    // Use SQLite online backup API for a guaranteed atomic, consistent snapshot
    await rwDb.backup(backupDbFile);
  } finally {
    rwDb.close();
  }
} catch (err) {
  // Fallback: online backup from read-only handle still produces consistent snapshot
  const roDb = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  try {
    await roDb.backup(backupDbFile);
    checkpointMode = `fallback_ro_backup:${err instanceof Error ? err.message : String(err)}`;
  } finally {
    roDb.close();
  }
}

fs.chmodSync(backupDbFile, 0o600);
const walStatAfter = fs.existsSync(`${DB_PATH}-wal`) ? fs.statSync(`${DB_PATH}-wal`).size : 0;

// Independently verify snapshot (integrity, FKs, row counts, SHA-256)
const verifyDb = new Database(backupDbFile, { readonly: true });
let verifySummary;
try {
  const ic = verifyDb.pragma('integrity_check');
  const fk = verifyDb.pragma('foreign_key_check');
  const { counts, total, tableCount } = collectTableCounts(verifyDb);
  const migrationsCount = counts.schema_migrations || 0;
  verifySummary = {
    integrityOk: ic.length === 1 && ic[0].integrity_check === 'ok',
    integrityResult: ic,
    foreignKeyViolations: fk.length,
    tableCount,
    totalRows: total,
    migrationsCount,
    tableCounts: counts,
  };
} finally {
  verifyDb.close();
}

const dbSha256 = sha256File(backupDbFile);
const dbSizeBytes = fs.statSync(backupDbFile).size;

// Build SHA-256 manifest for media directories (read-only)
const mediaFiles = [...listFilesRecursive(EXPORTS_DIR), ...listFilesRecursive(ASSETS_DIR)];
const exportsManifest = [];
let totalMediaBytes = 0;
for (const full of mediaFiles) {
  const st = fs.statSync(full);
  totalMediaBytes += st.size;
  exportsManifest.push({
    relativePath: path.relative(ROOT, full).replace(/\\/g, '/'),
    sizeBytes: st.size,
    sha256: sha256File(full),
    mtimeIso: st.mtime.toISOString(),
  });
}

const exportsManifestFile = path.join(OUT_DIR, 'exports-manifest.json');
fs.writeFileSync(
  exportsManifestFile,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      fileCount: exportsManifest.length,
      totalBytes: totalMediaBytes,
      files: exportsManifest,
    },
    null,
    2,
  ),
  { mode: 0o600 },
);

const manifest = {
  backupId: path.basename(OUT_DIR),
  createdAt: new Date().toISOString(),
  stage: '3A_local_backup_only',
  dbFile: path.relative(ROOT, backupDbFile).replace(/\\/g, '/'),
  dbSizeBytes,
  dbSha256,
  walCheckpointMode: checkpointMode,
  walCheckpointResult: checkpointResult,
  walBytesBefore: walStatBefore,
  walBytesAfter: walStatAfter,
  ...verifySummary,
  mediaFileCount: exportsManifest.length,
  mediaTotalBytes: totalMediaBytes,
  exportsManifestFile: path.relative(ROOT, exportsManifestFile).replace(/\\/g, '/'),
  exportsManifestSha256: sha256File(exportsManifestFile),
  appSecretPresentInEnv: Boolean(process.env.APP_SECRET && process.env.APP_SECRET.length > 0),
  appSecretLocalFileExists: fs.existsSync(path.resolve(ROOT, 'data/.app_secret')),
  externalNetworkCalls: 0,
};

const manifestFile = path.join(OUT_DIR, 'manifest.json');
fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), { mode: 0o600 });

console.log(
  JSON.stringify(
    {
      status: manifest.integrityOk && manifest.foreignKeyViolations === 0 ? 'ok' : 'failed',
      outDir: path.relative(ROOT, OUT_DIR).replace(/\\/g, '/'),
      dbSizeBytes: manifest.dbSizeBytes,
      dbSha256: manifest.dbSha256,
      walCheckpointMode: manifest.walCheckpointMode,
      walCheckpointResult: manifest.walCheckpointResult,
      walBytesBefore: manifest.walBytesBefore,
      walBytesAfter: manifest.walBytesAfter,
      integrityOk: manifest.integrityOk,
      foreignKeyViolations: manifest.foreignKeyViolations,
      tableCount: manifest.tableCount,
      totalRows: manifest.totalRows,
      mediaFileCount: manifest.mediaFileCount,
      mediaTotalBytes: manifest.mediaTotalBytes,
    },
    null,
    2,
  ),
);

if (!manifest.integrityOk || manifest.foreignKeyViolations > 0) {
  process.exit(1);
}
