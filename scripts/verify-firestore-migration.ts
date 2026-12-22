import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { FORBIDDEN_CLIENT_FIELDS, MAPPING_BY_TABLE } from '../server/repositories/types.ts';

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function parseArgs(argv: string[]) {
  const expIdx = argv.indexOf('--export-dir');
  const mediaIdx = argv.indexOf('--media-report');
  const dbIdx = argv.indexOf('--db');
  const outIdx = argv.indexOf('--out');
  return {
    exportDir: path.resolve(expIdx >= 0 && argv[expIdx + 1] ? argv[expIdx + 1] : '.migration-reports/export-latest'),
    mediaReportPath: path.resolve(
      mediaIdx >= 0 && argv[mediaIdx + 1] ? argv[mediaIdx + 1] : '.migration-reports/media-migration-report.json',
    ),
    dbPath: path.resolve(dbIdx >= 0 && argv[dbIdx + 1] ? argv[dbIdx + 1] : process.env.DATABASE_PATH || 'data/studio.db'),
    outPath: path.resolve(
      outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1] : '.migration-reports/verification-report.json',
    ),
  };
}

export function verifyMigrationReadiness(options: {
  exportDir: string;
  mediaReportPath: string;
  dbPath: string;
  outPath: string;
}) {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];

  // 1. SQLite integrity & mapping coverage
  const db = new Database(options.dbPath, { readonly: true });
  let liveTableCount = 0;
  try {
    const ic = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    const integrityOk = ic.length === 1 && ic[0].integrity_check === 'ok';
    checks.push({
      name: 'sqlite_integrity_check',
      ok: integrityOk,
      detail: integrityOk ? 'ok' : JSON.stringify(ic),
    });

    const fkViolations = (db.pragma('foreign_key_check') as unknown[]).length;
    checks.push({
      name: 'sqlite_foreign_key_check',
      ok: fkViolations === 0,
      detail: `violations=${fkViolations}`,
    });

    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    liveTableCount = tables.length;
    const unmapped = tables.filter((t) => !MAPPING_BY_TABLE.has(t));
    checks.push({
      name: 'table_mapping_coverage',
      ok: unmapped.length === 0,
      detail: `mapped=${tables.length - unmapped.length}/${tables.length}` + (unmapped.length ? ` unmapped=${unmapped.join(',')}` : ''),
    });
  } finally {
    db.close();
  }

  // 2. JSONL export checksums, duplicates & secret-leak scan
  const manifestPath = path.join(options.exportDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    checks.push({ name: 'export_manifest_present', ok: false, detail: `Missing ${manifestPath}` });
  } else {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      entries: Array<{
        table: string;
        quarantined: boolean;
        filePath?: string;
        sha256?: string;
        duplicateDocIds: string[];
      }>;
    };
    let checksumOk = true;
    let leakedSecrets = 0;
    let dupCount = 0;
    for (const e of manifest.entries) {
      dupCount += e.duplicateDocIds.length;
      if (e.quarantined || !e.filePath) continue;
      const fullPath = path.join(options.exportDir, e.filePath);
      if (!fs.existsSync(fullPath) || sha256File(fullPath) !== e.sha256) {
        checksumOk = false;
      } else {
        const lines = fs.readFileSync(fullPath, 'utf8').split('\n').filter(Boolean);
        for (const line of lines) {
          const parsed = JSON.parse(line) as { data: Record<string, unknown> };
          for (const k of Object.keys(parsed.data || {})) {
            if (FORBIDDEN_CLIENT_FIELDS.has(k)) leakedSecrets += 1;
          }
        }
      }
    }
    checks.push({ name: 'export_sha256_checksums', ok: checksumOk, detail: checksumOk ? 'all matched' : 'mismatch found' });
    checks.push({ name: 'export_zero_secret_leaks', ok: leakedSecrets === 0, detail: `leakedKeys=${leakedSecrets}` });
    checks.push({ name: 'export_zero_duplicate_ids', ok: dupCount === 0, detail: `duplicates=${dupCount}` });
  }

  // 3. Media report validation
  if (!fs.existsSync(options.mediaReportPath)) {
    checks.push({ name: 'media_report_present', ok: false, detail: `Missing ${options.mediaReportPath}` });
  } else {
    const media = JSON.parse(fs.readFileSync(options.mediaReportPath, 'utf8')) as {
      fileCount: number;
      invalidCount: number;
      totalMB: number;
    };
    checks.push({
      name: 'media_migration_validation',
      ok: media.invalidCount === 0,
      detail: `files=${media.fileCount}, totalMB=${media.totalMB}, invalid=${media.invalidCount}`,
    });
  }

  // 4. Windows worker preserved intact
  const workerExists = fs.existsSync('windows-worker/cloud_client.py') && fs.existsSync('windows-worker/storage_client.py');
  checks.push({
    name: 'windows_worker_preserved',
    ok: workerExists,
    detail: workerExists ? 'cloud_client.py & storage_client.py intact' : 'missing worker files',
  });

  const allOk = checks.every((c) => c.ok);
  const report = {
    generatedAt: new Date().toISOString(),
    ok: allOk,
    liveTableCount,
    checks,
  };
  fs.mkdirSync(path.dirname(options.outPath), { recursive: true });
  fs.writeFileSync(options.outPath, JSON.stringify(report, null, 2));
  return report;
}

const isCli = import.meta.url === `file://${process.argv[1]}`;
if (isCli) {
  const args = parseArgs(process.argv.slice(2));
  const report = verifyMigrationReadiness(args);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}
