import fs from 'node:fs';
import path from 'node:path';

/**
 * Restartable, idempotent SQLite-export -> Neon PostgreSQL importer.
 * STAGE 3A SAFETY LOCK:
 * - Defaults strictly to --dry-run (zero network calls, zero DB writes).
 * - Live execution (--apply) requires BOTH explicit flag AND STAGE3_ALLOW_LIVE_NEON=YES.
 */
const args = process.argv.slice(2);
const applyRequested = args.includes('--apply');
const dirArg = args.find((a) => !a.startsWith('--'));
const BACKUP_DIR = path.resolve(process.cwd(), dirArg || '');

if (!dirArg || !fs.existsSync(path.join(BACKUP_DIR, 'export-jsonl-manifest.json'))) {
  console.error('Usage: node scripts/stage3/migrate-sqlite-to-neon.mjs <backup-dir> [--dry-run | --apply]');
  process.exit(1);
}

if (applyRequested && process.env.STAGE3_ALLOW_LIVE_NEON !== 'YES') {
  console.error(
    'REFUSED: Live Neon import is locked during Stage 3A. Set STAGE3_ALLOW_LIVE_NEON=YES only after explicit Stage 3D approval.',
  );
  process.exit(2);
}

const manifest = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, 'export-jsonl-manifest.json'), 'utf8'));
const sql0001 = path.resolve(process.cwd(), 'migrations/pg/0001_initial_schema.sql');
const sql0002 = path.resolve(process.cwd(), 'migrations/pg/0002_stage3_controls.sql');
const sql0003 = path.resolve(process.cwd(), 'migrations/pg/0003_sync_sequences.sql');

if (!fs.existsSync(sql0001) || !fs.existsSync(sql0002) || !fs.existsSync(sql0003)) {
  console.error('Missing generated PostgreSQL migration SQL files under migrations/pg/. Run generate-pg-schema.mjs first.');
  process.exit(1);
}

if (!applyRequested) {
  // Dry-run validation: verify every JSONL file exists and parses cleanly; never connect to Neon
  let verifiedRows = 0;
  const tableChecks = [];
  for (const [tableName, meta] of Object.entries(manifest.tables)) {
    const filePath = path.join(BACKUP_DIR, meta.file);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing exported JSONL file: ${filePath}`);
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.trim() ? raw.trim().split('\n') : [];
    if (lines.length !== meta.rowCount) {
      throw new Error(`Row count mismatch for ${tableName}: manifest=${meta.rowCount}, file=${lines.length}`);
    }
    for (const line of lines) JSON.parse(line);
    verifiedRows += lines.length;
    tableChecks.push({ table: tableName, rows: lines.length, action: 'INSERT ... ON CONFLICT DO NOTHING (checkpointed)' });
  }

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        mode: 'dry_run_only',
        neonConnected: false,
        totalTablesVerified: tableChecks.length,
        totalRowsVerified: verifiedRows,
        compositeSha256: manifest.compositeSha256,
        plannedRepairsAwaitingApproval: manifest.plannedRepairsAwaitingApproval.length,
        sqlArtifactsPresent: [
          path.relative(process.cwd(), sql0001).replace(/\\/g, '/'),
          path.relative(process.cwd(), sql0002).replace(/\\/g, '/'),
          path.relative(process.cwd(), sql0003).replace(/\\/g, '/'),
        ],
        nextStep: 'Requires separate Stage 3D approval + DATABASE_URL_DIRECT + pg package installation.',
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

// Placeholder guard for Stage 3D once `pg` is approved and installed
console.error(
  'Live Neon --apply implementation is intentionally activated in Stage 3B/3D after `pg` is installed and approved.',
);
process.exit(2);
