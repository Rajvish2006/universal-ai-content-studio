import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FOLDER_CAPS: Record<string, { maxBytes: number; mimes: string[] }> = {
  source: { maxBytes: 250 * 1024 * 1024, mimes: ['video/', 'audio/', 'image/', 'text/plain'] },
  audio: { maxBytes: 100 * 1024 * 1024, mimes: ['audio/'] },
  subtitles: { maxBytes: 2 * 1024 * 1024, mimes: ['application/x-subrip', 'text/vtt', 'text/plain'] },
  thumbnails: { maxBytes: 15 * 1024 * 1024, mimes: ['image/'] },
  exports: { maxBytes: 500 * 1024 * 1024, mimes: ['video/'] },
};

function guessMime(ext: string): string {
  switch (ext) {
    case '.mp4': return 'video/mp4';
    case '.webm': return 'video/webm';
    case '.mov': return 'video/quicktime';
    case '.mp3': return 'audio/mpeg';
    case '.wav': return 'audio/wav';
    case '.m4a': return 'audio/mp4';
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.srt': return 'application/x-subrip';
    case '.vtt': return 'text/vtt';
    case '.ass':
    case '.txt': return 'text/plain';
    default: return 'application/octet-stream';
  }
}

function classifyFolder(ext: string, relPath: string): keyof typeof FOLDER_CAPS {
  if (['.mp4', '.webm', '.mov'].includes(ext)) return 'exports';
  if (['.mp3', '.wav', '.m4a'].includes(ext)) return 'audio';
  if (['.srt', '.vtt', '.ass'].includes(ext)) return 'subtitles';
  if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
    return relPath.includes('thumb') ? 'thumbnails' : 'source';
  }
  return 'source';
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '_').slice(0, 80) || 'file';
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results.sort();
}

function parseTargetOwnerAndProject(relFromExports: string): { ownerUid: string; projectId: string } {
  const parts = relFromExports.split(path.sep);
  const ownerUid = sanitizeSegment(parts[0] || 'unknown');
  const channelSeg = parts.find((p) => /^channel-\d+$/i.test(p)) || 'channel-0';
  const fileBase = path.basename(relFromExports);
  const contentMatch = fileBase.match(/content-(\d+)/i) || relFromExports.match(/scenes-(\d+)-(\d+)/i);
  const projectId = contentMatch
    ? sanitizeSegment(`${channelSeg}-content-${contentMatch[1]}`)
    : sanitizeSegment(`${channelSeg}-misc`);
  return { ownerUid, projectId };
}

function parseArgs(argv: string[]) {
  const outIdx = argv.indexOf('--report');
  const srcIdx = argv.indexOf('--source');
  return {
    sourceDir: path.resolve(srcIdx >= 0 && argv[srcIdx + 1] ? argv[srcIdx + 1] : 'data/exports'),
    reportPath: path.resolve(
      outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1] : '.migration-reports/media-migration-report.json',
    ),
    commit: argv.includes('--commit'),
  };
}

export function planMediaStorageMigration(options: { sourceDir: string; reportPath: string; commit: boolean }) {
  if (options.commit && !process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
    throw new Error(
      'LIVE COMMIT BLOCKED (Starter Tier): firebase-admin Storage IAM and signed URLs are unavailable on gleaming-dispatch-1kx2q. Use dry-run mode or authenticated browser Client SDK uploads (uploadProjectAssetToStorage).',
    );
  }

  const files = walkFiles(options.sourceDir);
  const byFolder: Record<string, { count: number; bytes: number }> = {};
  const seenChecksums = new Map<string, string>();
  const duplicates: Array<{ file: string; duplicateOf: string; sha256: string }> = [];
  const warnings: Array<{ file: string; warning: string }> = [];
  const mapped: Array<{
    legacyPath: string;
    targetPath: string;
    folder: string;
    contentType: string;
    sizeBytes: number;
    sha256: string;
    valid: boolean;
  }> = [];

  let totalBytes = 0;
  for (const fullPath of files) {
    const stat = fs.statSync(fullPath);
    const rel = path.relative(options.sourceDir, fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = guessMime(ext);
    const folder = classifyFolder(ext, rel);
    const cap = FOLDER_CAPS[folder];
    const sha256 = sha256File(fullPath);
    const { ownerUid, projectId } = parseTargetOwnerAndProject(rel);
    const targetPath = `users/${ownerUid}/projects/${projectId}/${folder}/${sha256.slice(0, 8)}-${sanitizeSegment(path.basename(fullPath))}`;

    const mimeAllowed = cap.mimes.some((m) => (m.endsWith('/') ? contentType.startsWith(m) : contentType === m));
    const sizeAllowed = stat.size > 0 && stat.size <= cap.maxBytes;
    const valid = mimeAllowed && sizeAllowed;
    if (!mimeAllowed) warnings.push({ file: rel, warning: `Disallowed MIME ${contentType} for folder ${folder}` });
    if (!sizeAllowed) warnings.push({ file: rel, warning: `Size ${stat.size} violates ${folder} cap (${cap.maxBytes})` });

    const existing = seenChecksums.get(sha256);
    if (existing) {
      duplicates.push({ file: rel, duplicateOf: existing, sha256 });
    } else {
      seenChecksums.set(sha256, rel);
    }

    byFolder[folder] = byFolder[folder] || { count: 0, bytes: 0 };
    byFolder[folder].count += 1;
    byFolder[folder].bytes += stat.size;
    totalBytes += stat.size;

    mapped.push({
      legacyPath: path.relative(process.cwd(), fullPath),
      targetPath,
      folder,
      contentType,
      sizeBytes: stat.size,
      sha256,
      valid,
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    mode: options.commit ? 'commit_emulator' : 'dry_run',
    bucket: process.env.FIREBASE_STORAGE_BUCKET || 'gleaming-dispatch-1kx2q.firebasestorage.app',
    sourceDir: path.relative(process.cwd(), options.sourceDir),
    fileCount: mapped.length,
    totalBytes,
    totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    byFolder,
    invalidCount: mapped.filter((m) => !m.valid).length,
    duplicateCount: duplicates.length,
    duplicates,
    warnings,
    files: mapped,
  };

  fs.mkdirSync(path.dirname(options.reportPath), { recursive: true });
  fs.writeFileSync(options.reportPath, JSON.stringify(report, null, 2));
  return report;
}

const isCli = import.meta.url === `file://${process.argv[1]}`;
if (isCli) {
  const args = parseArgs(process.argv.slice(2));
  const report = planMediaStorageMigration(args);
  console.log(
    JSON.stringify(
      {
        mode: report.mode,
        bucket: report.bucket,
        fileCount: report.fileCount,
        totalMB: report.totalMB,
        byFolder: report.byFolder,
        invalidCount: report.invalidCount,
        duplicateCount: report.duplicateCount,
        warningCount: report.warnings.length,
        reportPath: path.relative(process.cwd(), args.reportPath),
      },
      null,
      2,
    ),
  );
  if (report.invalidCount > 0) {
    process.exitCode = 1;
  }
}
