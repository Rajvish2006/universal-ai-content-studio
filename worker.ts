import 'dotenv/config';
import { db } from './server/db.ts';
import { closePostgresPools } from './server/db/pg.ts';
import {
  checkConnectivityAndResume,
  processNextPendingJob,
  recoverInterruptedJobs,
  runScheduledDailyWorkflows,
} from './server/services/scheduler.ts';
import { runDueChannelAgents } from './server/services/agent.ts';
import { reclaimExpiredWorkerLeases } from './server/services/workerQueue.ts';
import { dispatchDueMorningReportsIST } from './server/services/reports.ts';
import { ensureQueueColumnsSync, reclaimExpiredAtomicLeases } from './server/services/jobQueue.ts';
import { getActiveRenderCount } from './server/services/ffmpegGuard.ts';

/**
 * Separated background worker entrypoint (shares Docker image with API server).
 * - Run with `--once` for bounded Cloud Run Job / sparse cron bursts.
 * - Handles SIGTERM / SIGINT gracefully so active jobs recover cleanly on restart.
 */
const runOnce = process.argv.includes('--once');
const maxJobsPerBurst = Math.max(1, Math.min(10, Number(process.env.WORKER_MAX_JOBS_PER_BURST || 3) || 3));
let shuttingDown = false;

async function runSingleTick(): Promise<{ jobsProcessed: number; agentsRan: number }> {
  ensureQueueColumnsSync(db);
  await reclaimExpiredAtomicLeases(db);
  reclaimExpiredWorkerLeases(db);

  const { recovery } = await checkConnectivityAndResume(db, { force: true });
  await runScheduledDailyWorkflows(db);
  const agentsRan = await runDueChannelAgents(db);

  let jobsProcessed = 0;
  for (let i = 0; i < maxJobsPerBurst; i++) {
    if (shuttingDown || getActiveRenderCount() >= 1) break;
    const processed = await processNextPendingJob(db, false);
    if (!processed && recovery.resumed === 0) break;
    if (processed) jobsProcessed += 1;
    else break;
  }

  await dispatchDueMorningReportsIST(db);
  return { jobsProcessed, agentsRan };
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[worker] Received ${signal}; finishing graceful shutdown...`);
  try {
    await closePostgresPools();
    db.close();
  } catch {
    // ignore close errors on exit
  }
  process.exit(0);
}

process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });

async function main(): Promise<void> {
  ensureQueueColumnsSync(db);
  const recovered = recoverInterruptedJobs(db);
  if (recovered > 0) {
    console.log(`[worker] Recovered ${recovered} interrupted job(s) on startup.`);
  }

  if (runOnce) {
    const result = await runSingleTick();
    console.log(`[worker] Burst complete: ${JSON.stringify(result)}`);
    await shutdown('DONE_ONCE');
    return;
  }

  const intervalMs = Math.max(15_000, Number(process.env.WORKER_POLL_INTERVAL_MS || 60_000) || 60_000);
  console.log(`[worker] Running bounded worker loop (interval=${intervalMs}ms, maxBurst=${maxJobsPerBurst}).`);
  while (!shuttingDown) {
    try {
      await runSingleTick();
    } catch (err) {
      console.error('[worker] Tick error:', err instanceof Error ? err.message : String(err));
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

void main();
