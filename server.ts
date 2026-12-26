import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config, validateProductionConfig } from './server/config.ts';
import { db } from './server/db.ts';
import { createStudioApp } from './server/app.ts';
import {
  checkConnectivityAndResume,
  processNextPendingJob,
  recoverInterruptedJobs,
} from './server/services/scheduler.ts';
import { runDueChannelAgents } from './server/services/agent.ts';
import { reclaimExpiredWorkerLeases } from './server/services/workerQueue.ts';
import { dispatchDueMorningReportsIST } from './server/services/reports.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function startServer() {
  validateProductionConfig();
  const recovered = recoverInterruptedJobs(db);
  if (recovered > 0) {
    console.log(`Recovered ${recovered} interrupted persistent job(s) on startup.`);
  }
  const reclaimed = reclaimExpiredWorkerLeases(db);
  if (reclaimed > 0) {
    console.log(`Reclaimed ${reclaimed} expired worker job lease(s) on startup.`);
  }

  const wakeAutomation = () => {
    setImmediate(() => {
      void runDueChannelAgents(db).then((ran) => {
        if (ran > 0) void processNextPendingJob(db);
        else void processNextPendingJob(db);
      });
    });
  };

  const app = createStudioApp(db, { onAutomationWakeup: wakeAutomation });

  const distDir = path.resolve(__dirname, 'frontend/dist');
  const distIndex = path.join(distDir, 'index.html');
  const hasDist = fs.existsSync(distIndex);
  const isProd = process.env.NODE_ENV === 'production' || hasDist;

  if (isProd) {
    if (hasDist) {
      app.use(express.static(distDir, { dotfiles: 'ignore', index: false }));
      app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api/')) {
          return res.status(404).json({ detail: 'API endpoint not found' });
        }
        return res.sendFile(distIndex, { dotfiles: 'deny' }, (err) => {
          if (err && !res.headersSent) next(err);
        });
      });
    } else {
      app.get('*', (req, res) => {
        if (req.path.startsWith('/api/')) {
          return res.status(404).json({ detail: 'API endpoint not found' });
        }
        return res
          .status(503)
          .type('text/plain')
          .send('Frontend build missing. Run "npm run build" before starting in production mode.');
      });
    }
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      configFile: path.resolve(__dirname, 'frontend/vite.config.js'),
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const runEmbeddedWorker = String(process.env.WORKER_MODE || 'embedded').trim().toLowerCase() !== 'external';
  const intervals: Array<ReturnType<typeof setInterval>> = [];

  if (runEmbeddedWorker) {
    intervals.push(
      setInterval(() => {
        void processNextPendingJob(db);
      }, 5000),
    );

    intervals.push(
      setInterval(() => {
        reclaimExpiredWorkerLeases(db);
        void checkConnectivityAndResume(db).then(({ recovery }) => {
          if (recovery.resumed > 0) void processNextPendingJob(db);
        });
        void dispatchDueMorningReportsIST(db);
        void runDueChannelAgents(db).then((ran) => {
          if (ran > 0) void processNextPendingJob(db);
        });
      }, 60000),
    );

    const startupConnTimer = setTimeout(() => {
      void checkConnectivityAndResume(db, { force: true }).then(({ recovery }) => {
        if (recovery.resumed > 0) void processNextPendingJob(db);
      });
    }, 2500);
    startupConnTimer.unref?.();

    const startupJobTimer = setTimeout(() => {
      void processNextPendingJob(db);
    }, 1500);
    startupJobTimer.unref?.();

    const startupAgentTimer = setTimeout(() => {
      void runDueChannelAgents(db).then((ran) => {
        if (ran > 0) void processNextPendingJob(db);
      });
    }, 8000);
    startupAgentTimer.unref?.();

    const startupReportTimer = setTimeout(() => {
      void dispatchDueMorningReportsIST(db);
    }, 60000);
    startupReportTimer.unref?.();
  } else {
    console.log('WORKER_MODE=external: embedded intervals disabled (API-only mode).');
  }

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(`Universal AI Content Studio listening on http://0.0.0.0:${config.port}`);
  });

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[api] Received ${signal}; starting graceful shutdown...`);
    for (const iv of intervals) clearInterval(iv);

    const forceExit = setTimeout(() => {
      console.error('[api] Graceful shutdown timed out after 10s; forcing exit.');
      process.exit(1);
    }, 10_000);
    forceExit.unref?.();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    try {
      const { closePostgresPools } = await import('./server/db/pg.ts');
      await closePostgresPools();
    } catch {
      // ignore if pg pool was never initialized
    }
    try {
      db.close();
    } catch {
      // ignore close error
    }
    clearTimeout(forceExit);
    process.exit(0);
  };

  process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
  process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
}

startServer();
