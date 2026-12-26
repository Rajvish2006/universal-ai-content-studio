#!/usr/bin/env node
/**
 * Stage 3D Channel Anomaly Repair Tool (DRY-RUN BY DEFAULT)
 * Repairs only the two documented pre-migration anomalies:
 *   1. channels.tenant_id = '' where the owner uniquely maps to a single tenant_id
 *   2. channels.agent_auto_approve = 1 on owners with publishing_mode = 'review'
 *
 * SAFETY:
 *   - Default mode is --dry-run (opens DB read-only and prints exact planned SQL updates).
 *   - --apply refuses to run unless --confirm-backup-sha256=<sha256> matches a verified backup file.
 *   - Runs inside an atomic transaction and prints before/after row counts.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const dbArg = args.find((a) => a.startsWith('--db='));
const backupShaArg = args.find((a) => a.startsWith('--confirm-backup-sha256='));
const backupFileArg = args.find((a) => a.startsWith('--backup-file='));

const ROOT = process.cwd();
const DB_PATH = dbArg ? path.resolve(dbArg.slice(5)) : path.join(ROOT, 'data', 'studio.db');
const BACKUP_FILE = backupFileArg
  ? path.resolve(backupFileArg.slice(14))
  : path.join(ROOT, 'backups', 'stage3a-latest', 'studio.db');

if (!fs.existsSync(DB_PATH)) {
  console.error(`ERROR: Database file not found: ${DB_PATH}`);
  process.exit(1);
}

if (apply) {
  const confirmedSha = backupShaArg ? backupShaArg.slice(24).trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(confirmedSha)) {
    console.error('ERROR: --apply requires --confirm-backup-sha256=<64-char-hex-sha256>');
    process.exit(1);
  }
  if (!fs.existsSync(BACKUP_FILE)) {
    console.error(`ERROR: Backup file not found for SHA-256 verification: ${BACKUP_FILE}`);
    process.exit(1);
  }
  const actualBackupSha = crypto.createHash('sha256').update(fs.readFileSync(BACKUP_FILE)).digest('hex');
  if (actualBackupSha !== confirmedSha) {
    console.error(`ERROR: Backup SHA-256 mismatch. Expected ${confirmedSha}, actual ${actualBackupSha}. Aborting.`);
    process.exit(1);
  }
}

const db = new Database(DB_PATH, { readonly: !apply, fileMustExist: true });

try {
  const emptyTenantRows = db
    .prepare(
      `SELECT id, owner_uid, name, platform, tenant_id
       FROM channels
       WHERE tenant_id = '' OR tenant_id IS NULL
       ORDER BY id ASC`,
    )
    .all();

  const tenantResolutions = emptyTenantRows.map((ch) => {
    const memberships = db
      .prepare(
        `SELECT DISTINCT tenant_id FROM tenant_members
         WHERE uid = ? AND active = 1`,
      )
      .all(ch.owner_uid);
    let resolvedTenant = memberships.length === 1 ? memberships[0].tenant_id : null;
    if (!resolvedTenant) {
      const owned = db
        .prepare('SELECT id FROM tenants WHERE owner_uid = ? LIMIT 2')
        .all(ch.owner_uid);
      if (owned.length === 1) resolvedTenant = owned[0].id;
    }
    return {
      channelId: ch.id,
      name: ch.name,
      platform: ch.platform,
      ownerUid: ch.owner_uid,
      beforeTenantId: ch.tenant_id || '',
      afterTenantId: resolvedTenant,
      action: resolvedTenant ? 'SET_TENANT_ID' : 'SKIP_AMBIGUOUS_TENANT',
    };
  });

  const autoApproveRows = db
    .prepare(
      `SELECT id, name, platform, owner_uid, agent_auto_approve,
              COALESCE(publishing_mode, 'review') AS publishing_mode,
              COALESCE(approval_required, 1) AS approval_required
       FROM channels
       WHERE agent_auto_approve = 1 AND COALESCE(publishing_mode, 'review') = 'review'
       ORDER BY id ASC`,
    )
    .all()
    .map((ch) => ({
      channelId: ch.id,
      name: ch.name,
      platform: ch.platform,
      ownerUid: ch.owner_uid,
      beforeAutoApprove: ch.agent_auto_approve,
      afterAutoApprove: 0,
      reason: `publishing_mode=${ch.publishing_mode}, approval_required=${ch.approval_required}`,
    }));

  const summary = {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    dbPath: DB_PATH,
    tenantRepairsPlanned: tenantResolutions.filter((r) => r.action === 'SET_TENANT_ID').length,
    tenantRepairsSkipped: tenantResolutions.filter((r) => r.action !== 'SET_TENANT_ID').length,
    autoApproveDisablesPlanned: autoApproveRows.length,
    tenantResolutions,
    autoApproveRows,
  };

  if (apply) {
    const tx = db.transaction(() => {
      const now = new Date().toISOString();
      const setTenant = db.prepare('UPDATE channels SET tenant_id = ?, updated_at = ? WHERE id = ? AND (tenant_id = \'\' OR tenant_id IS NULL)');
      const disableAuto = db.prepare('UPDATE channels SET agent_auto_approve = 0, updated_at = ? WHERE id = ? AND agent_auto_approve = 1');

      let tenantUpdated = 0;
      for (const r of tenantResolutions) {
        if (r.action === 'SET_TENANT_ID' && r.afterTenantId) {
          tenantUpdated += setTenant.run(r.afterTenantId, now, r.channelId).changes;
        }
      }

      let autoDisabled = 0;
      for (const r of autoApproveRows) {
        autoDisabled += disableAuto.run(now, r.channelId).changes;
      }

      return { tenantUpdated, autoDisabled };
    });

    const applied = tx();
    console.log(JSON.stringify({ ...summary, applied }, null, 2));
  } else {
    console.log(JSON.stringify(summary, null, 2));
  }
} finally {
  db.close();
}
