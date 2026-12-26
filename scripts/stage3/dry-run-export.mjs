import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const ROOT = process.cwd();
const BACKUP_DIR = path.resolve(ROOT, process.argv[2] || '');
if (!process.argv[2] || !fs.existsSync(path.join(BACKUP_DIR, 'studio.db'))) {
  console.error('Usage: node scripts/stage3/dry-run-export.mjs <backup-dir-containing-studio.db>');
  process.exit(1);
}

const DB_PATH = path.join(BACKUP_DIR, 'studio.db');
const TABLES_DIR = path.join(BACKUP_DIR, 'tables');
fs.mkdirSync(TABLES_DIR, { recursive: true, mode: 0o700 });

const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const dateRe = /^\d{4}-\d{2}-\d{2}$/;

function strictValidateRow(tableName, row, jsonCols, tsCols) {
  const pk = row.id ?? row.uid ?? row.owner_uid ?? row.nonce ?? row.version ?? '';
  for (const jc of jsonCols) {
    if (row[jc] === null || row[jc] === undefined) continue;
    try {
      JSON.parse(String(row[jc]));
    } catch {
      throw new Error(`STRICT_VALIDATION_FAILED: Invalid JSON in ${tableName}.${jc} (pk=${pk})`);
    }
  }
  for (const tc of tsCols) {
    if (row[tc] === null || row[tc] === undefined) continue;
    const valid = tc === 'report_date' ? dateRe.test(String(row[tc])) : isoRe.test(String(row[tc]));
    if (!valid) {
      throw new Error(`STRICT_VALIDATION_FAILED: Invalid timestamp in ${tableName}.${tc} (pk=${pk}, val=${String(row[tc])})`);
    }
  }
}

function stableJson(obj) {
  const sorted = {};
  for (const k of Object.keys(obj).sort()) sorted[k] = obj[k];
  return JSON.stringify(sorted);
}

// Self-test strict validator against injected bad fixtures (in-memory only)
let badJsonCaught = false;
try {
  strictValidateRow('_selftest', { id: 1, payload_json: '{bad' }, ['payload_json'], []);
} catch {
  badJsonCaught = true;
}
let badTsCaught = false;
try {
  strictValidateRow('_selftest', { id: 1, created_at: 'not-a-date' }, [], ['created_at']);
} catch {
  badTsCaught = true;
}
if (!badJsonCaught || !badTsCaught) {
  throw new Error('Strict validation self-test failed.');
}

const db = new Database(DB_PATH, { readonly: true });
try {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();

  // Dynamic tenant ownership verification — zero hardcoded tenant IDs
  const tenantMatches = db
    .prepare(
      `SELECT c.id AS channel_id, c.owner_uid, c.tenant_id AS current_tenant_id,
              c.publishing_mode, c.approval_required, c.agent_auto_approve,
              (SELECT GROUP_CONCAT(t.id, ',')
                 FROM tenants t
                 JOIN tenant_members tm ON tm.tenant_id = t.id
                WHERE t.owner_uid = c.owner_uid AND tm.uid = c.owner_uid AND tm.active = 1) AS resolved_tenant_ids
       FROM channels c ORDER BY c.id`,
    )
    .all();

  const plannedRepairs = [];
  for (const ch of tenantMatches) {
    const candidates = ch.resolved_tenant_ids ? String(ch.resolved_tenant_ids).split(',').filter(Boolean) : [];
    if (candidates.length !== 1) {
      throw new Error(
        `AMBIGUOUS_TENANT_OWNER: channel #${ch.channel_id} owner ${ch.owner_uid} matched ${candidates.length} active owner tenants (expected exactly 1).`,
      );
    }
    if (!ch.current_tenant_id) {
      plannedRepairs.push({
        type: 'backfill_tenant_id_on_import_only',
        channelId: ch.channel_id,
        resolvedTenantId: candidates[0],
        appliedToSqlite: false,
      });
    }
    if (ch.publishing_mode === 'review' && Number(ch.agent_auto_approve) === 1) {
      plannedRepairs.push({
        type: 'set_agent_auto_approve_zero_on_import_only',
        channelId: ch.channel_id,
        previousValue: 1,
        proposedValue: 0,
        appliedToSqlite: false,
      });
    }
  }

  const exportManifest = {
    sourceDb: path.relative(ROOT, DB_PATH).replace(/\\/g, '/'),
    mode: 'dry_run_export_only',
    strictValidationSelfTest: { badJsonCaught, badTsCaught },
    dynamicTenantCheckPassed: true,
    plannedRepairsAwaitingApproval: plannedRepairs,
    totalTables: tables.length,
    totalRows: 0,
    tables: {},
  };

  for (const { name } of tables) {
    const cols = db.prepare(`PRAGMA table_info("${name}")`).all();
    const jsonCols = cols.filter((c) => c.name.endsWith('_json')).map((c) => c.name);
    const tsCols = cols
      .filter((c) => (c.name.endsWith('_at') || c.name === 'report_date') && String(c.type).toUpperCase() === 'TEXT')
      .map((c) => c.name);

    const pkCol = cols.find((c) => c.pk === 1)?.name;
    const orderClause = pkCol ? `ORDER BY "${pkCol}" ASC` : '';
    const rows = db.prepare(`SELECT * FROM "${name}" ${orderClause}`).all();

    const hash = crypto.createHash('sha256');
    const lines = [];
    for (const row of rows) {
      strictValidateRow(name, row, jsonCols, tsCols);
      const line = stableJson(row);
      hash.update(line + '\n');
      lines.push(line);
    }

    const outPath = path.join(TABLES_DIR, `${name}.jsonl`);
    fs.writeFileSync(outPath, lines.join('\n') + (lines.length ? '\n' : ''), { mode: 0o600 });
    const fileSha = hash.digest('hex');

    exportManifest.totalRows += rows.length;
    exportManifest.tables[name] = {
      rowCount: rows.length,
      sha256: fileSha,
      file: `tables/${name}.jsonl`,
    };
  }

  // Deterministic composite checksum across all tables for idempotency verification
  const compositeHash = crypto
    .createHash('sha256')
    .update(
      Object.keys(exportManifest.tables)
        .sort()
        .map((k) => `${k}:${exportManifest.tables[k].rowCount}:${exportManifest.tables[k].sha256}`)
        .join('\n'),
    )
    .digest('hex');
  exportManifest.compositeSha256 = compositeHash;

  const manifestPath = path.join(BACKUP_DIR, 'export-jsonl-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(exportManifest, null, 2), { mode: 0o600 });

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        totalTables: exportManifest.totalTables,
        totalRows: exportManifest.totalRows,
        compositeSha256: compositeHash,
        strictValidationSelfTest: exportManifest.strictValidationSelfTest,
        dynamicTenantCheckPassed: true,
        plannedRepairsCount: plannedRepairs.length,
        plannedRepairsAwaitingApproval: plannedRepairs,
        externalNetworkCalls: 0,
      },
      null,
      2,
    ),
  );
} finally {
  db.close();
}
