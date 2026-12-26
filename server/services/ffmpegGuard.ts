import fs from 'node:fs';
import os from 'node:os';

export type RenderFormat = 'shorts' | 'long_form' | 'storyteller';

export interface FfmpegResourcePolicy {
  maxConcurrentRenders: number;
  maxThreads: number;
  maxRssBytes: number;
  minFreeTmpBytes: number;
  maxDurationSeconds: number;
  maxOutputBytes: number;
  timeoutMs: number;
}

export const DEFAULT_SHORTS_POLICY: FfmpegResourcePolicy = {
  maxConcurrentRenders: 1,
  maxThreads: 2,
  maxRssBytes: 768 * 1024 * 1024, // 768 MB on 1 GiB container
  minFreeTmpBytes: 512 * 1024 * 1024, // 512 MB free scratch required
  maxDurationSeconds: 180,
  maxOutputBytes: 100 * 1024 * 1024, // 100 MB
  timeoutMs: 180_000, // 3 min wall-clock cap
};

export const DEFAULT_LONGFORM_POLICY: FfmpegResourcePolicy = {
  maxConcurrentRenders: 1,
  maxThreads: 2,
  maxRssBytes: 768 * 1024 * 1024,
  minFreeTmpBytes: 768 * 1024 * 1024,
  maxDurationSeconds: 600, // 10 min free-tier cap
  maxOutputBytes: 250 * 1024 * 1024, // 250 MB
  timeoutMs: 420_000, // 7 min wall-clock cap
};

export class FfmpegLimitError extends Error {
  status = 429;
  code: string;

  constructor(code: string, message: string, status = 429) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function getFfmpegPolicy(format: RenderFormat = 'shorts'): FfmpegResourcePolicy {
  return format === 'long_form' || format === 'storyteller'
    ? { ...DEFAULT_LONGFORM_POLICY }
    : { ...DEFAULT_SHORTS_POLICY };
}

export function assertRenderDurationAllowed(durationSeconds: number, format: RenderFormat = 'shorts'): void {
  const policy = getFfmpegPolicy(format);
  const d = Number(durationSeconds || 0);
  if (!Number.isFinite(d) || d <= 0) {
    throw new FfmpegLimitError('INVALID_DURATION', 'Render duration must be a positive number.', 422);
  }
  if (d > policy.maxDurationSeconds) {
    throw new FfmpegLimitError(
      'DURATION_LIMIT_EXCEEDED',
      `Requested duration (${d}s) exceeds free-tier ${format} limit (${policy.maxDurationSeconds}s).`,
      422,
    );
  }
}

export function assertRenderedFileSizeAllowed(sizeBytes: number, format: RenderFormat = 'shorts'): void {
  const policy = getFfmpegPolicy(format);
  if (sizeBytes > policy.maxOutputBytes) {
    throw new FfmpegLimitError(
      'OUTPUT_SIZE_LIMIT_EXCEEDED',
      `Rendered output (${Math.round(sizeBytes / 1048576)} MB) exceeds free-tier ${format} limit (${Math.round(policy.maxOutputBytes / 1048576)} MB).`,
      422,
    );
  }
}

export function checkScratchDiskAvailable(
  targetDir: string = os.tmpdir(),
  minFreeBytes: number = DEFAULT_SHORTS_POLICY.minFreeTmpBytes,
): { ok: boolean; freeBytes: number | null } {
  try {
    if (typeof fs.statfsSync !== 'function') {
      return { ok: true, freeBytes: null };
    }
    const stat = fs.statfsSync(targetDir);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    return { ok: freeBytes >= minFreeBytes, freeBytes };
  } catch {
    return { ok: true, freeBytes: null };
  }
}

export function checkMemoryWithinPolicy(policy: FfmpegResourcePolicy = DEFAULT_SHORTS_POLICY): {
  ok: boolean;
  rssBytes: number;
  maxRssBytes: number;
} {
  const rssBytes = process.memoryUsage().rss;
  return { ok: rssBytes <= policy.maxRssBytes, rssBytes, maxRssBytes: policy.maxRssBytes };
}

/**
 * Returns bounded FFmpeg thread flags so CPU usage stays predictable on free-tier containers.
 */
export function buildBoundedFfmpegFlags(format: RenderFormat = 'shorts'): string[] {
  const policy = getFfmpegPolicy(format);
  return ['-threads', String(policy.maxThreads), '-filter_threads', '1', '-filter_complex_threads', '1'];
}

// Strict in-process render concurrency limiter (FREE_TIER_ONLY: max 1 concurrent render)
let activeRenders = 0;

export function getActiveRenderCount(): number {
  return activeRenders;
}

export async function withRenderConcurrencySlot<T>(
  format: RenderFormat,
  task: (policy: FfmpegResourcePolicy) => Promise<T>,
  options?: { scratchDir?: string; skipDiskCheck?: boolean; skipMemoryCheck?: boolean },
): Promise<T> {
  const policy = getFfmpegPolicy(format);
  if (activeRenders >= policy.maxConcurrentRenders) {
    throw new FfmpegLimitError(
      'RENDER_CONCURRENCY_BUSY',
      `Maximum concurrent renders (${policy.maxConcurrentRenders}) reached. Job will retry on next tick.`,
      429,
    );
  }
  if (!options?.skipMemoryCheck) {
    const mem = checkMemoryWithinPolicy(policy);
    if (!mem.ok) {
      throw new FfmpegLimitError(
        'MEMORY_LIMIT_EXCEEDED',
        `Worker RSS (${Math.round(mem.rssBytes / 1048576)} MB) exceeds safe render threshold (${Math.round(mem.maxRssBytes / 1048576)} MB).`,
        503,
      );
    }
  }
  if (!options?.skipDiskCheck) {
    const disk = checkScratchDiskAvailable(options?.scratchDir || os.tmpdir(), policy.minFreeTmpBytes);
    if (!disk.ok) {
      throw new FfmpegLimitError(
        'SCRATCH_DISK_LOW',
        `Insufficient temporary disk space (${Math.round((disk.freeBytes || 0) / 1048576)} MB free < ${Math.round(policy.minFreeTmpBytes / 1048576)} MB required).`,
        507,
      );
    }
  }

  activeRenders += 1;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      task(policy),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new FfmpegLimitError(
              'RENDER_TIMEOUT',
              `Render exceeded bounded wall-clock limit (${Math.round(policy.timeoutMs / 1000)}s).`,
              504,
            ),
          );
        }, policy.timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    activeRenders = Math.max(0, activeRenders - 1);
  }
}
