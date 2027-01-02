# Running the updated studio

The project uses Node.js 22 or later, npm, FFmpeg and FFprobe. Install the dependencies with `npm ci --ignore-scripts`, build with `npm run build`, and launch with `npm start`. For development, use `npm run dev`. This installation uses the SQLite binaries included in the package on supported platforms.

The server defaults to port 3000 for AI Studio preview. Hosted environments may supply a different port through `PORT`.

## Automation

The embedded server checks daily workflows, channel agents, connectivity and reports on a recurring timer. Repeated ticks for the same task are coalesced while it is running. If using a separate worker, set `WORKER_MODE=external` on the API server and run `node worker.ts`. The worker also checks daily workflows and limits each burst to the configured job count.

Use the automation dashboard to inspect the queue, review drafts and manage channel policies. Live publication requires the relevant connected platform account and the channel's publishing policy. Simulation mode is enabled by default. Configure the AI provider and platform integrations as described in the main README before expecting live generation or publishing.

## Verification

`npm run lint` checks TypeScript. `npm run build` builds the interface. `npm run test:automation` runs dashboard, offline-resume and background-task tests.

The FFmpeg character-render test can be run with `npx tsx --test --test-name-pattern="Animated 4-frame explainer character" tests/studio.test.ts`.

The earlier checkout's `tests/offline-retry-pipeline.test.ts` is excluded from TypeScript checks on this branch because it references APIs absent from the supplied ZIP. It remains in the repository for comparison.
