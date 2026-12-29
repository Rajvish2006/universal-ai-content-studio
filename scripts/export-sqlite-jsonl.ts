import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import {
  FORBIDDEN_CLIENT_FIELDS,
  MAPPING_BY_TABLE,
  buildDeterministicDocId,
} from '../server/repositories/types.ts';

function sha256TextOrFile(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function parseArgs(argv: string[]) {
  const outIdx = argv.indexOf('--out');
  const dbIdx = argv.indexOf('--db');
  return {
    dbPath: path.resolve(dbIdx >= 0 && argv[dbIdx + 1] ? argv[dbIdx + 1] : process.env.DATABASE_PATH || 'data/studio.db'),
    outDir: path.resolve(outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1] : '.migration-reports/export-latest'),
  };
}

export interface TableExportManifestEntry {
  table: string;
  collection: string;
  accessTier: string;
  rowCount: number;
  exportedRowCount: number;
  quarantined: boolean;
  filePath?: string;
  sha256?: string;
  duplicateDocIds: string[];
  strippedColumns: string[];
}

export function exportSqliteToJsonl(dbPath: string, outDir: string) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite database not found at ${dbPath}`);
  }
  const tablesDir = path.join(outDir, 'tables');
  const quarantinedDir = path.join(outDir, 'quarantined');
  fs.mkdirSync(tablesDir, { recursive: true });
  fs.mkdirSync(quarantinedDir, { recursive: true });

  const db = new Database(dbPath, { readonly: true });
  try {
    const ic = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    const integrityOk = ic.length === 1 && ic[0].integrity_check === 'ok';
    const fkViolations = (db.pragma('foreign_key_check') as unknown[]).length;
    const liveTables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);

    const unmappedTables = liveTables.filter((t) => !MAPPING_BY_TABLE.has(t));
    const entries: TableExportManifestEntry[] = [];
    let totalRows = 0;

    for (const table of liveTables) {
      const mapping = MAPPING_BY_TABLE.get(table);
      const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>;
      totalRows += rows.length;

      if (!mapping || mapping.accessTier === 'server_only') {
        const metaPath = path.join(quarantinedDir, `${table}.meta.json`);
        const meta = {
          table,
          collection: mapping?.collection || 'unmapped',
          accessTier: mapping?.accessTier || 'unmapped',
          rowCount: rows.length,
          note: 'Quarantined: server-only or unmapped table. Raw records are NOT exported to client-target JSONL.',
          exportedAt: new Date().toISOString(),
        };
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
        entries.push({
          table,
          collection: mapping?.collection || 'unmapped',
          accessTier: mapping?.accessTier || 'unmapped',
          rowCount: rows.length,
          exportedRowCount: 0,
          quarantined: true,
          duplicateDocIds: [],
          strippedColumns: [...(mapping?.excludedFields || [])],
        });
        continue;
      }

      const seenIds = new Set<string>();
      const duplicateDocIds: string[] = [];
      const strippedSet = new Set<string>(mapping.excludedFields);
      const lines: string[] = [];

      rows.forEach((rawRow, idx) => {
        const docId = buildDeterministicDocId(table, rawRow, idx);
        if (seenIds.has(docId)) {
          duplicateDocIds.push(docId);
        } else {
          seenIds.add(docId);
        }
        const sanitized: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawRow)) {
          if (FORBIDDEN_CLIENT_FIELDS.has(k) || mapping.excludedFields.includes(k)) {
            strippedSet.add(k);
            continue;
          }
          sanitized[k] = v;
        }
        lines.push(
          JSON.stringify({
            _meta: {
              table,
              collection: mapping.collection,
              accessTier: mapping.accessTier,
              docId,
              legacyId: rawRow.id ?? null,
            },
            data: sanitized,
          }),
        );
      });

      const filePath = path.join(tablesDir, `${table}.jsonl`);
      fs.writeFileSync(filePath, lines.length ? `${lines.join('\n')}\n` : '');
      entries.push({
        table,
        collection: mapping.collection,
        accessTier: mapping.accessTier,
        rowCount: rows.length,
        exportedRowCount: rows.length,
        quarantined: false,
        filePath: path.relative(outDir, filePath),
        sha256: sha256TextOrFile(filePath),
        duplicateDocIds,
        strippedColumns: Array.from(strippedSet).sort(),
      });
    }

    const manifest = {
      generatedAt: new Date().toISOString(),
      sourceDb: path.relative(process.cwd(), dbPath),
      integrityOk,
      foreignKeyViolations: fkViolations,
      tableCount: liveTables.length,
      totalRows,
      unmappedTables,
      quarantinedTables: entries.filter((e) => e.quarantined).map((e) => e.table),
      duplicateIdCount: entries.reduce((sum, e) => sum + e.duplicateDocIds.length, 0),
      entries,
    };

    const manifestPath = path.join(outDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    return { manifestPath, manifest };
  } finally {
    db.close();
  }
}

const isCli = import.meta.url === `file://${process.argv[1]}`;
if (isCli) {
  const { dbPath, outDir } = parseArgs(process.argv.slice(2));
  const { manifestPath, manifest } = exportSqliteToJsonl(dbPath, outDir);
  console.log(
    JSON.stringify(
      {
        status: 'exported',
        manifestPath: path.relative(process.cwd(), manifestPath),
        integrityOk: manifest.integrityOk,
        foreignKeyViolations: manifest.foreignKeyViolations,
        tableCount: manifest.tableCount,
        totalRows: manifest.totalRows,
        quarantinedTables: manifest.quarantinedTables,
        unmappedTables: manifest.unmappedTables,
        duplicateIdCount: manifest.duplicateIdCount,
      },
      null,
      2,
    ),
  );
  if (!manifest.integrityOk || manifest.foreignKeyViolations > 0 || manifest.unmappedTables.length > 0) {
    process.exitCode = 1;
  }
}
