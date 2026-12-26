import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

/**
 * Isolated rollback restore drill (NEVER modifies live data/studio.db!).
 * Explicitly tests:
 *  1. Stale -wal and -shm sidecar cleanup before swap.
 *  2. SHA-256 checksum match against manifest.json.
 *  3. SQLite integrity_check === 'ok' and foreign_key_check === [].
 *  4. Exact 33-table row-count parity with source manifest.
 */
const ROOT = process.cwd();
const BACKUP_DIR = path.resolve(ROOT, process.argv[2] || '');
if (!process.argv[2] || !fs.existsSync(path.join(BACKUP_DIR, 'manifest.json'))) {
  console.error('Usage: node scripts/stage3/rollback-drill.mjs <backup-dir>');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, 'manifest.json'), 'utf8'));
const backupDbPath = path.join(BACKUP_DIR, 'studio.db');

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uacs-rollback-drill-'));
const targetDbPath = path.join(tmpDir, 'studio.db');

try {
  // Simulate pre-existing stale WAL/SHM sidecars next to target DB path
  fs.writeFileSync(`${targetDbPath}-wal`, Buffer.from('stale-wal-bytes-should-be-removed'));
  fs.writeFileSync(`${targetDbPath}-shm`, Buffer.from('stale-shm-bytes-should-be-removed'));

  // Safe restore sequence: remove/isolate stale sidecars BEFORE atomic rename
  const staleRemoved = [];
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${targetDbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      fs.unlinkSync(sidecar);
      staleRemoved.push(suffix);
    }
  }

  const tmpCopy = `${targetDbPath}.restoring-${process.pid}`;
  fs.copyFileSync(backupDbPath, tmpCopy);
  fs.renameSync(tmpCopy, targetDbPath);

  const restoredSha = sha256File(targetDbPath);
  const shaMatched = restoredSha === manifest.dbSha256;

  const preOpenSidecarsGone =
    staleRemoved.length === 2 &&
    !fs.existsSync(`${targetDbPath}-wal`) &&
    !fs.existsSync(`${targetDbPath}-shm`);

  const checkDb = new Database(targetDbPath, { readonly: true });
  let integrityOk = false;
  let fkViolations = -1;
  let restoredTotalRows = 0;
  let countMismatches = 0;
  try {
    const ic = checkDb.pragma('integrity_check');
    integrityOk = ic.length === 1 && ic[0].integrity_check === 'ok';
    fkViolations = checkDb.pragma('foreign_key_check').length;
    for (const [tbl, expectedCount] of Object.entries(manifest.tableCounts)) {
      const actual = Number(checkDb.prepare(`SELECT COUNT(*) AS c FROM "${tbl}"`).get().c);
      restoredTotalRows += actual;
      if (actual !== Number(expectedCount)) countMismatches++;
    }
  } finally {
    checkDb.close();
  }

  const passed =
    shaMatched &&
    integrityOk &&
    fkViolations === 0 &&
    countMismatches === 0 &&
    preOpenSidecarsGone;

  console.log(
    JSON.stringify(
      {
        status: passed ? 'ok' : 'failed',
        isolatedTempDirUsed: true,
        liveDbTouched: false,
        staleSidecarsRemoved: staleRemoved,
        shaMatched,
        integrityOk,
        fkViolations,
        restoredTotalRows,
        expectedTotalRows: manifest.totalRows,
        countMismatches,
      },
      null,
      2,
    ),
  );
  if (!passed) process.exit(1);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
