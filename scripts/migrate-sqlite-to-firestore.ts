import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { FORBIDDEN_CLIENT_FIELDS } from '../server/repositories/types.ts';

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function parseArgs(argv: string[]) {
  const inIdx = argv.indexOf('--input');
  const outIdx = argv.indexOf('--report');
  const batchIdx = argv.indexOf('--batch-size');
  const commit = argv.includes('--commit');
  const batchSize = Math.min(
    400,
    Math.max(10, Number(batchIdx >= 0 ? argv[batchIdx + 1] : process.env.MIGRATION_BATCH_SIZE || 250) || 250),
  );
  return {
    inputDir: path.resolve(inIdx >= 0 && argv[inIdx + 1] ? argv[inIdx + 1] : '.migration-reports/export-latest'),
    reportPath: path.resolve(
      outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1] : '.migration-reports/firestore-migration-report.json',
    ),
    batchSize,
    commit,
  };
}

export function runFirestoreMigrationPlan(options: {
  inputDir: string;
  reportPath: string;
  batchSize: number;
  commit: boolean;
}) {
  const manifestPath = path.join(options.inputDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Export manifest not found at ${manifestPath}. Run scripts/export-sqlite-jsonl.ts first.`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    entries: Array<{
      table: string;
      collection: string;
      accessTier: string;
      rowCount: number;
      quarantined: boolean;
      filePath?: string;
      sha256?: string;
      duplicateDocIds: string[];
    }>;
  };

  if (options.commit && !process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      'LIVE COMMIT BLOCKED (Starter Tier): firebase-admin Firestore IAM is unavailable on gleaming-dispatch-1kx2q without upgrading the project. Use dry-run mode or point FIRESTORE_EMULATOR_HOST to a local emulator for testing.',
    );
  }

  let wouldCreate = 0;
  let wouldSkipQuarantined = 0;
  let checksumFailures = 0;
  let secretViolations = 0;
  let duplicateIds = 0;
  const deadLetter: Array<{ table: string; docId?: string; reason: string }> = [];
  const tableSummaries: Array<{
    table: string;
    collection: string;
    accessTier: string;
    plannedDocs: number;
    batches: number;
    quarantined: boolean;
    checksumMatched: boolean;
  }> = [];

  for (const entry of manifest.entries) {
    if (entry.quarantined || !entry.filePath) {
      wouldSkipQuarantined += entry.rowCount;
      tableSummaries.push({
        table: entry.table,
        collection: entry.collection,
        accessTier: entry.accessTier,
        plannedDocs: 0,
        batches: 0,
        quarantined: true,
        checksumMatched: true,
      });
      continue;
    }

    const fullPath = path.join(options.inputDir, entry.filePath);
    if (!fs.existsSync(fullPath)) {
      checksumFailures += 1;
      deadLetter.push({ table: entry.table, reason: `Missing export file ${entry.filePath}` });
      continue;
    }
    const actualSha = sha256File(fullPath);
    const checksumMatched = actualSha === entry.sha256;
    if (!checksumMatched) {
      checksumFailures += 1;
      deadLetter.push({ table: entry.table, reason: `SHA-256 mismatch (expected ${entry.sha256}, got ${actualSha})` });
    }

    const seen = new Set<string>();
    const rawLines = fs.readFileSync(fullPath, 'utf8').split('\n').filter(Boolean);
    for (const line of rawLines) {
      const parsed = JSON.parse(line) as { _meta: { docId: string }; data: Record<string, unknown> };
      const docId = parsed._meta?.docId || '';
      if (!docId || seen.has(docId)) {
        duplicateIds += 1;
        deadLetter.push({ table: entry.table, docId, reason: 'Duplicate or empty deterministic docId' });
        continue;
      }
      seen.add(docId);
      const leakedKeys = Object.keys(parsed.data || {}).filter((k) => FORBIDDEN_CLIENT_FIELDS.has(k));
      if (leakedKeys.length > 0) {
        secretViolations += leakedKeys.length;
        deadLetter.push({ table: entry.table, docId, reason: `Forbidden secret fields present: ${leakedKeys.join(',')}` });
        continue;
      }
      wouldCreate += 1;
    }

    tableSummaries.push({
      table: entry.table,
      collection: entry.collection,
      accessTier: entry.accessTier,
      plannedDocs: seen.size,
      batches: seen.size > 0 ? Math.ceil(seen.size / options.batchSize) : 0,
      quarantined: false,
      checksumMatched,
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    mode: options.commit ? 'commit_emulator' : 'dry_run',
    firestoreDatabaseId: process.env.FIRESTORE_DATABASE_ID || 'ai-studio-universalaiconte-7279f73f-d890-477c-9074-1ba4c99ed1bd',
    batchSize: options.batchSize,
    wouldCreate,
    wouldSkipQuarantined,
    checksumFailures,
    secretViolations,
    duplicateIds,
    deadLetterCount: deadLetter.length,
    deadLetter,
    tableSummaries,
  };

  fs.mkdirSync(path.dirname(options.reportPath), { recursive: true });
  fs.writeFileSync(options.reportPath, JSON.stringify(report, null, 2));
  return report;
}

const isCli = import.meta.url === `file://${process.argv[1]}`;
if (isCli) {
  const args = parseArgs(process.argv.slice(2));
  const report = runFirestoreMigrationPlan(args);
  console.log(
    JSON.stringify(
      {
        mode: report.mode,
        wouldCreate: report.wouldCreate,
        wouldSkipQuarantined: report.wouldSkipQuarantined,
        checksumFailures: report.checksumFailures,
        secretViolations: report.secretViolations,
        duplicateIds: report.duplicateIds,
        deadLetterCount: report.deadLetterCount,
        reportPath: path.relative(process.cwd(), args.reportPath),
      },
      null,
      2,
    ),
  );
  if (report.checksumFailures > 0 || report.secretViolations > 0 || report.duplicateIds > 0) {
    process.exitCode = 1;
  }
}
