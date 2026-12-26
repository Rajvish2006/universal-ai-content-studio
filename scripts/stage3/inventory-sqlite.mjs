import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const ROOT = process.cwd();
const DB_PATH = path.resolve(ROOT, process.env.STAGE3_DB_PATH || 'data/studio.db');
const OUT_DIR = path.resolve(ROOT, process.argv[2] || 'backups/stage3a-inventory');

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function parseTableConstraints(sql) {
  const checks = [];
  const uniques = [];
  const checkRe = /CHECK\s*\(/gi;
  let m;
  while ((m = checkRe.exec(sql)) !== null) {
    let depth = 0;
    let i = m.index + m[0].length - 1;
    const start = m.index;
    for (; i < sql.length; i++) {
      if (sql[i] === '(') depth++;
      else if (sql[i] === ')') {
        depth--;
        if (depth === 0) {
          checks.push(sql.slice(start, i + 1).replace(/\s+/g, ' ').trim());
          break;
        }
      }
    }
  }
  const uniqRe = /UNIQUE\s*\([^)]+\)/gi;
  while ((m = uniqRe.exec(sql)) !== null) {
    uniques.push(m[0].replace(/\s+/g, ' ').trim());
  }
  return { checks, uniques };
}

fs.mkdirSync(OUT_DIR, { recursive: true, mode: 0o700 });

const db = new Database(DB_PATH, { readonly: true });
try {
  const integrityRows = db.pragma('integrity_check');
  const fkViolations = db.pragma('foreign_key_check');
  const journalMode = db.pragma('journal_mode', { simple: true });
  const pageSize = db.pragma('page_size', { simple: true });
  const pageCount = db.pragma('page_count', { simple: true });
  const freelistCount = db.pragma('freelist_count', { simple: true });

  const tableRows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();

  const sequenceRows = db
    .prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name")
    .all();
  const seqMap = Object.fromEntries(sequenceRows.map((r) => [r.name, Number(r.seq)]));

  const indexRows = db
    .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY tbl_name, name")
    .all();

  const triggerRows = db
    .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name")
    .all();

  const viewRows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type='view' ORDER BY name")
    .all();

  const migrations = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version').all();

  const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;

  const tables = [];
  let totalRows = 0;
  let badJsonCount = 0;
  let badTimestampCount = 0;
  const anomalies = [];

  for (const t of tableRows) {
    const columns = db.prepare(`PRAGMA table_info("${t.name}")`).all();
    const foreignKeys = db.prepare(`PRAGMA foreign_key_list("${t.name}")`).all();
    const indexes = indexRows.filter((ix) => ix.tbl_name === t.name);
    const { checks, uniques } = parseTableConstraints(t.sql || '');
    const rowCount = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${t.name}"`).get().c);
    totalRows += rowCount;

    const jsonCols = columns.filter((c) => c.name.endsWith('_json')).map((c) => c.name);
    const tsCols = columns
      .filter((c) => (c.name.endsWith('_at') || c.name === 'report_date') && String(c.type).toUpperCase() === 'TEXT')
      .map((c) => c.name);

    const hasAutoincrement = /AUTOINCREMENT/i.test(t.sql || '');
    const rows = db.prepare(`SELECT * FROM "${t.name}"`).all();
    for (const r of rows) {
      const pkLabel = r.id ?? r.uid ?? r.owner_uid ?? r.nonce ?? r.version ?? '';
      for (const jc of jsonCols) {
        if (r[jc] === null || r[jc] === undefined) continue;
        try {
          JSON.parse(String(r[jc]));
        } catch {
          badJsonCount++;
          anomalies.push({ type: 'invalid_json', table: t.name, pk: pkLabel, column: jc });
        }
      }
      for (const tc of tsCols) {
        if (r[tc] === null || r[tc] === undefined) continue;
        const ok = tc === 'report_date' ? dateRe.test(String(r[tc])) : isoRe.test(String(r[tc]));
        if (!ok) {
          badTimestampCount++;
          anomalies.push({ type: 'invalid_timestamp', table: t.name, pk: pkLabel, column: tc });
        }
      }
    }

    tables.push({
      name: t.name,
      sqliteSql: t.sql,
      rowCount,
      hasAutoincrement,
      sequenceValue: seqMap[t.name] ?? null,
      columns: columns.map((c) => ({
        cid: c.cid,
        name: c.name,
        type: c.type,
        notnull: Boolean(c.notnull),
        defaultValue: c.dflt_value,
        pk: c.pk,
      })),
      foreignKeys: foreignKeys.map((f) => ({
        id: f.id,
        seq: f.seq,
        table: f.table,
        from: f.from,
        to: f.to,
        onUpdate: f.on_update,
        onDelete: f.on_delete,
      })),
      checks,
      uniques,
      indexes: indexes.map((ix) => ({ name: ix.name, sql: ix.sql })),
    });
  }

  // Dynamic tenant ownership verification (read-only — never mutates DB, never hardcodes tenant ID)
  const channelTenantCheck = db
    .prepare(
      `SELECT c.id, c.name, c.platform, c.owner_uid, c.tenant_id,
              c.publishing_mode, c.approval_required, c.agent_auto_approve,
              (SELECT COUNT(*) FROM tenants t WHERE t.owner_uid = c.owner_uid) AS matching_tenants,
              (SELECT COUNT(*) FROM tenants t
                 JOIN tenant_members tm ON tm.tenant_id = t.id
                WHERE t.owner_uid = c.owner_uid AND tm.uid = c.owner_uid AND tm.active = 1) AS verified_owner_matches
       FROM channels c
       ORDER BY c.id`,
    )
    .all();

  const reviewModeAnomalies = channelTenantCheck.filter(
    (c) => c.publishing_mode === 'review' && Number(c.agent_auto_approve) === 1,
  );
  const emptyTenantChannels = channelTenantCheck.filter((c) => !c.tenant_id || String(c.tenant_id).trim() === '');

  const inventory = {
    generatedAt: new Date().toISOString(),
    sourceDbPath: path.relative(ROOT, DB_PATH),
    sourceDbSizeBytes: fs.statSync(DB_PATH).size,
    sourceDbSha256: sha256File(DB_PATH),
    pragmas: {
      journalMode,
      pageSize,
      pageCount,
      freelistCount,
    },
    integrityOk: integrityRows.length === 1 && integrityRows[0].integrity_check === 'ok',
    integrityResult: integrityRows,
    foreignKeyViolations: fkViolations,
    tableCount: tables.length,
    indexCount: indexRows.length,
    triggerCount: triggerRows.length,
    viewCount: viewRows.length,
    totalRows,
    migrationsCount: migrations.length,
    migrations,
    badJsonCount,
    badTimestampCount,
    anomalies,
    channelTenantCheck: channelTenantCheck.map((c) => ({
      id: c.id,
      name: c.name,
      platform: c.platform,
      ownerUid: c.owner_uid,
      currentTenantId: c.tenant_id,
      publishingMode: c.publishing_mode,
      approvalRequired: Number(c.approval_required),
      agentAutoApprove: Number(c.agent_auto_approve),
      matchingTenants: Number(c.matching_tenants),
      verifiedOwnerMatches: Number(c.verified_owner_matches),
    })),
    summaryFlags: {
      emptyTenantChannelIds: emptyTenantChannels.map((c) => c.id),
      reviewModeAutoApproveAnomalyChannelIds: reviewModeAnomalies.map((c) => c.id),
    },
    tables,
    indexes: indexRows,
    triggers: triggerRows,
    views: viewRows,
    sequences: sequenceRows,
  };

  const outFile = path.join(OUT_DIR, 'inventory.json');
  fs.writeFileSync(outFile, JSON.stringify(inventory, null, 2), { mode: 0o600 });

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        outFile: path.relative(ROOT, outFile),
        tableCount: inventory.tableCount,
        indexCount: inventory.indexCount,
        triggerCount: inventory.triggerCount,
        viewCount: inventory.viewCount,
        totalRows: inventory.totalRows,
        migrationsCount: inventory.migrationsCount,
        integrityOk: inventory.integrityOk,
        foreignKeyViolations: inventory.foreignKeyViolations.length,
        badJsonCount: inventory.badJsonCount,
        badTimestampCount: inventory.badTimestampCount,
        emptyTenantChannelIds: inventory.summaryFlags.emptyTenantChannelIds,
        reviewModeAutoApproveAnomalyChannelIds: inventory.summaryFlags.reviewModeAutoApproveAnomalyChannelIds,
      },
      null,
      2,
    ),
  );
} finally {
  db.close();
}
