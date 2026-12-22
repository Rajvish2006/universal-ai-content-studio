import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { config } from '../server/config.ts';
import { OPERATIONAL_TABLE_INVENTORY } from '../server/services/backup.ts';
import { isValidDefaultBucketUrl } from '../server/services/storage.ts';
import {
  FORBIDDEN_CLIENT_FIELDS,
  SQLITE_TO_FIRESTORE_MAPPINGS,
  buildDeterministicDocId,
  createWorkspaceRepository,
  resolveDataBackendMode,
} from '../server/repositories/index.ts';
import { exportSqliteToJsonl } from '../scripts/export-sqlite-jsonl.ts';
import { runFirestoreMigrationPlan } from '../scripts/migrate-sqlite-to-firestore.ts';
import { planMediaStorageMigration } from '../scripts/migrate-media-to-storage.ts';
import { verifyMigrationReadiness } from '../scripts/verify-firestore-migration.ts';

const LIVE_DB_PATH = path.resolve('data/studio.db');

describe('Phase C — Starter Tier Schema, Rules & Migration Tooling', () => {
  it('maps all 33 live SQLite tables in repositories, backup inventory, blueprint, and rules', () => {
    const db = new Database(LIVE_DB_PATH, { readonly: true });
    let liveTables: string[] = [];
    try {
      liveTables = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
    } finally {
      db.close();
    }
    assert.equal(liveTables.length, 33, `Expected 33 live SQLite tables, got ${liveTables.length}`);

    const repoTables = new Set(SQLITE_TO_FIRESTORE_MAPPINGS.map((m) => m.table));
    const backupTables = new Set(OPERATIONAL_TABLE_INVENTORY.map((m) => m.table));
    for (const t of liveTables) {
      assert.equal(repoTables.has(t), true, `Missing repository mapping for table: ${t}`);
      assert.equal(backupTables.has(t), true, `Missing backup inventory entry for table: ${t}`);
    }

    const blueprint = JSON.parse(fs.readFileSync('firebase-blueprint.json', 'utf8')) as {
      firestore: Record<string, unknown>;
    };
    const rules = fs.readFileSync('firestore.rules', 'utf8');
    for (const m of SQLITE_TO_FIRESTORE_MAPPINGS) {
      const topCollection = m.collection.split('/')[0];
      assert.equal(
        Object.keys(blueprint.firestore).some((p) => p.startsWith(`/${topCollection}/`)),
        true,
        `Missing blueprint path for collection: ${topCollection}`,
      );
      assert.equal(
        rules.includes(`match /${topCollection}/`),
        true,
        `Missing firestore.rules match block for collection: ${topCollection}`,
      );
    }
  });

  it('defaults DATA_BACKEND to sqlite and reports Starter Tier IAM boundary truthfully', () => {
    assert.equal(config.dataBackend, 'sqlite');
    assert.equal(resolveDataBackendMode(''), 'sqlite');
    assert.equal(resolveDataBackendMode('invalid'), 'sqlite');
    assert.equal(resolveDataBackendMode('dual'), 'dual');
    assert.equal(resolveDataBackendMode('firestore'), 'firestore');

    const db = new Database(LIVE_DB_PATH, { readonly: true });
    try {
      const repo = createWorkspaceRepository(db, 'dual');
      const caps = repo.getCapabilities();
      assert.equal(caps.requestedMode, 'dual');
      assert.equal(caps.effectiveServerBackend, 'sqlite');
      assert.equal(caps.adminSdkIamAvailable, false);
      assert.equal(caps.totalMappedTables, 33);
      assert.equal(caps.serverOnlyTables.includes('platform_accounts'), true);
      assert.equal(caps.serverOnlyTables.includes('admin_credentials'), true);
      assert.throws(() => repo.listByOwner('platform_accounts', 'any_uid'), /server-only/i);
      assert.throws(() => repo.listByOwner('nonexistent_table', 'any_uid'), /Unmapped table/i);
    } finally {
      db.close();
    }
  });

  it('enforces hardened firestore.rules and storage.rules invariants (Starter Tier)', () => {
    const fsRules = fs.readFileSync('firestore.rules', 'utf8');
    assert.match(fsRules, /match \/\{document=\*\*\} \{\s*allow read, write: if false;/);
    assert.match(fsRules, /request\.auth\.token\.email_verified == true/);
    assert.doesNotMatch(fsRules, /request\.auth\.token\.(admin|role|tenantId)/);
    for (const vault of ['channelCredentials', 'adminCredentials', 'oauthNonces', 'systemState', 'dataDeletionRequests', 'schemaMigrations']) {
      assert.match(fsRules, new RegExp(`match /${vault}/\\{[^}]+\\} \\{\\s*allow read, write: if false;`));
    }
    assert.match(fsRules, /match \/messages\/\{messageId\}/);

    const stRules = fs.readFileSync('storage.rules', 'utf8');
    assert.match(stRules, /request\.auth\.token\.email_verified == true/);
    assert.doesNotMatch(stRules, /request\.auth\.token\.(admin|tenantId)/);
    assert.match(stRules, /match \/users\/\{userId\}\/projects\/\{projectId\}\/\{folder\}\/\{fileName\}/);
    assert.match(stRules, /match \/reels\/\{userId\}\/\{\w+=\*\*\}/);
    assert.match(stRules, /text\/vtt/);
  });

  it('validates both legacy reels/ and structured users/{uid}/projects/ default bucket URLs', () => {
    const bucket = config.defaultBucket;
    assert.ok(bucket.length > 0, 'Expected default storage bucket configured');
    const uid = 'userABC123';
    const otherUid = 'otherUser999';

    assert.equal(
      isValidDefaultBucketUrl(`https://firebasestorage.googleapis.com/v0/b/${bucket}/o/reels%2F${uid}%2Fvideo.mp4?alt=media`, uid),
      true,
    );
    assert.equal(
      isValidDefaultBucketUrl(`https://firebasestorage.googleapis.com/v0/b/${bucket}/o/users%2F${uid}%2Fprojects%2Fproj1%2Fexports%2Fout.mp4?alt=media`, uid),
      true,
    );
    assert.equal(
      isValidDefaultBucketUrl(`https://storage.googleapis.com/${bucket}/users/${uid}/projects/proj1/exports/out.mp4`, uid),
      true,
    );
    // Cross-user rejected
    assert.equal(
      isValidDefaultBucketUrl(`https://firebasestorage.googleapis.com/v0/b/${bucket}/o/users%2F${otherUid}%2Fprojects%2Fproj1%2Fexports%2Fout.mp4?alt=media`, uid),
      false,
    );
    // Non-HTTPS rejected
    assert.equal(
      isValidDefaultBucketUrl(`http://storage.googleapis.com/${bucket}/users/${uid}/projects/proj1/exports/out.mp4`, uid),
      false,
    );
    // Wrong bucket rejected
    assert.equal(
      isValidDefaultBucketUrl(`https://storage.googleapis.com/wrong-bucket/users/${uid}/projects/proj1/exports/out.mp4`, uid),
      false,
    );
  });

  it('builds deterministic IDs and blocks duplicate/secret exports in dry-run pipeline', () => {
    assert.equal(buildDeterministicDocId('tenant_members', { tenant_id: 't1', uid: 'u1' }, 0), 't1_u1');
    assert.equal(buildDeterministicDocId('user_settings', { owner_uid: 'u1' }, 0), 'u1');
    assert.equal(buildDeterministicDocId('content_projects', { id: 42, cloud_id: 'draft_abc' }, 0), 'draft_abc');
    assert.equal(buildDeterministicDocId('niches', { id: 7 }, 0), 'niche_7');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-c-dryrun-'));
    try {
      const exportDir = path.join(tmpRoot, 'export');
      const fsReportPath = path.join(tmpRoot, 'fs-report.json');
      const mediaReportPath = path.join(tmpRoot, 'media-report.json');
      const verifyReportPath = path.join(tmpRoot, 'verify-report.json');

      const { manifest } = exportSqliteToJsonl(LIVE_DB_PATH, exportDir);
      assert.equal(manifest.integrityOk, true);
      assert.equal(manifest.foreignKeyViolations, 0);
      assert.equal(manifest.tableCount, 33);
      assert.equal(manifest.unmappedTables.length, 0);
      assert.equal(manifest.duplicateIdCount, 0);
      assert.equal(manifest.quarantinedTables.includes('platform_accounts'), true);

      // Dry-run succeeds with 0 checksum/secret/duplicate errors
      const fsReport = runFirestoreMigrationPlan({
        inputDir: exportDir,
        reportPath: fsReportPath,
        batchSize: 100,
        commit: false,
      });
      assert.equal(fsReport.mode, 'dry_run');
      assert.equal(fsReport.checksumFailures, 0);
      assert.equal(fsReport.secretViolations, 0);
      assert.equal(fsReport.duplicateIds, 0);

      // Live commit without emulator MUST refuse safely on Starter Tier
      assert.throws(
        () => runFirestoreMigrationPlan({ inputDir: exportDir, reportPath: fsReportPath, batchSize: 100, commit: true }),
        /Starter Tier/i,
      );

      const mediaReport = planMediaStorageMigration({
        sourceDir: path.resolve('data/exports'),
        reportPath: mediaReportPath,
        commit: false,
      });
      assert.equal(mediaReport.mode, 'dry_run');
      assert.equal(mediaReport.invalidCount, 0);
      assert.throws(
        () => planMediaStorageMigration({ sourceDir: path.resolve('data/exports'), reportPath: mediaReportPath, commit: true }),
        /Starter Tier/i,
      );

      const verifyReport = verifyMigrationReadiness({
        exportDir,
        mediaReportPath,
        dbPath: LIVE_DB_PATH,
        outPath: verifyReportPath,
      });
      assert.equal(verifyReport.ok, true, JSON.stringify(verifyReport.checks));
      assert.equal(FORBIDDEN_CLIENT_FIELDS.has('token_ciphertext'), true);
      assert.equal(FORBIDDEN_CLIENT_FIELDS.has('password_hash'), true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
