import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { config } from './server/config.ts';
import { db } from './server/db.ts';
import { createStudioApp } from './server/app.ts';
import { processNextPendingJob, recoverInterruptedJobs } from './server/services/scheduler.ts';
import { runDueChannelAgents } from './server/services/agent.ts';
import { reclaimExpiredWorkerLeases } from './server/services/workerQueue.ts';
import { dispatchDueMorningReportsIST } from './server/services/reports.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function startServer() {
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
  const hasDist = fs.existsSync(path.join(distDir, 'index.html'));
  const isProd = process.env.NODE_ENV === 'production' || (process.env.npm_lifecycle_event === 'start' && hasDist);

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      configFile: path.resolve(__dirname, 'frontend/vite.config.js'),
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  setInterval(() => {
    void processNextPendingJob(db);
  }, 5000);

  setInterval(() => {
    reclaimExpiredWorkerLeases(db);
    void dispatchDueMorningReportsIST(db);
    void runDueChannelAgents(db).then((ran) => {
      if (ran > 0) void processNextPendingJob(db);
    });
  }, 60000);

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

  app.listen(config.port, '0.0.0.0', () => {
    console.log(`Universal AI Content Studio listening on http://0.0.0.0:${config.port}`);
  });
}

startServer();
