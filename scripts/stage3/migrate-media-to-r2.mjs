import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/**
 * Restartable private Cloudflare R2 media migration & SHA-256 verification plan script.
 * STAGE 3A SAFETY LOCK:
 * - Defaults strictly to --dry-run (zero network calls, zero R2 uploads).
 * - Live execution (--apply) requires BOTH explicit flag AND STAGE3_ALLOW_LIVE_R2=YES.
 */
const ROOT = process.cwd();
const args = process.argv.slice(2);
const applyRequested = args.includes('--apply');
const dirArg = args.find((a) => !a.startsWith('--'));
const BACKUP_DIR = path.resolve(ROOT, dirArg || '');

if (!dirArg || !fs.existsSync(path.join(BACKUP_DIR, 'exports-manifest.json')) || !fs.existsSync(path.join(BACKUP_DIR, 'studio.db'))) {
  console.error('Usage: node scripts/stage3/migrate-media-to-r2.mjs <backup-dir> [--dry-run | --apply]');
  process.exit(1);
}

if (applyRequested && process.env.STAGE3_ALLOW_LIVE_R2 !== 'YES') {
  console.error(
    'REFUSED: Live R2 upload is locked during Stage 3A. Set STAGE3_ALLOW_LIVE_R2=YES only after explicit Stage 3D approval.',
  );
  process.exit(2);
}

const exportsManifest = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, 'exports-manifest.json'), 'utf8'));
const db = new Database(path.join(BACKUP_DIR, 'studio.db'), { readonly: true });

function safeSegment(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function classifyKind(relPath) {
  if (relPath.endsWith('.mp4')) return 'video';
  if (relPath.endsWith('.png') || relPath.endsWith('.jpg') || relPath.endsWith('.jpeg')) return 'thumbnail';
  if (relPath.endsWith('.srt') || relPath.endsWith('.vtt')) return 'subtitles';
  if (relPath.endsWith('.wav') || relPath.endsWith('.mp3')) return 'audio';
  return 'asset';
}

function sha256File(fullPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
}

try {
  const projects = db
    .prepare('SELECT id, owner_uid, channel_id, rendered_path, thumbnail_path, subtitle_path FROM content_projects')
    .all();

  const pathToOwner = new Map();
  for (const p of projects) {
    for (const field of ['rendered_path', 'thumbnail_path', 'subtitle_path']) {
      if (!p[field]) continue;
      const base = path.basename(String(p[field]));
      pathToOwner.set(base, { ownerUid: p.owner_uid, channelId: p.channel_id, contentId: p.id });
    }
  }

  const plannedUploads = [];
  let totalBytes = 0;
  let multipartCount = 0;
  let unmatchedCount = 0;

  for (const f of exportsManifest.files) {
    const absPath = path.resolve(ROOT, f.relativePath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Missing local media file during dry-run: ${f.relativePath}`);
    }
    const actualSha = sha256File(absPath);
    if (actualSha !== f.sha256) {
      throw new Error(`SHA-256 mismatch on ${f.relativePath}: manifest=${f.sha256}, actual=${actualSha}`);
    }
    const base = path.basename(f.relativePath);
    const meta = pathToOwner.get(base);
    if (!meta) unmatchedCount++;
    const kind = classifyKind(f.relativePath);
    const ownerSeg = meta ? safeSegment(meta.ownerUid) : 'unmatched';
    const contentSeg = meta ? String(meta.contentId) : '0';
    const objectKey = `users/${ownerSeg}/projects/${contentSeg}/${kind}/${safeSegment(base)}`;
    const isMultipart = f.sizeBytes > 20 * 1024 * 1024;
    if (isMultipart) multipartCount++;
    totalBytes += f.sizeBytes;

    plannedUploads.push({
      relativePath: f.relativePath,
      objectKey,
      kind,
      sizeBytes: f.sizeBytes,
      sha256: actualSha,
      uploadMethod: isMultipart ? 'multipart_10mb' : 'single_put',
      ownerMatched: Boolean(meta),
      ownerUid: meta?.ownerUid || null,
      contentId: meta?.contentId || null,
    });
  }

  const planPath = path.join(BACKUP_DIR, 'r2-media-dryrun-plan.json');
  fs.writeFileSync(
    planPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        mode: 'dry_run_only',
        r2Connected: false,
        fileCount: plannedUploads.length,
        totalBytes,
        multipartCount,
        unmatchedCount,
        uploads: plannedUploads,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  if (applyRequested) {
    console.error('Live R2 --apply is intentionally activated in Stage 3D after private R2 bucket provisioning and approval.');
    process.exit(2);
  }

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        mode: 'dry_run_only',
        r2Connected: false,
        fileCount: plannedUploads.length,
        totalMB: Number((totalBytes / 1048576).toFixed(2)),
        multipartCount,
        unmatchedCount,
        planFile: path.relative(ROOT, planPath).replace(/\\/g, '/'),
      },
      null,
      2,
    ),
  );
} finally {
  db.close();
}
