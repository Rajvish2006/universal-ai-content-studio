# Stage 3D — Live Cutover & Rollback Runbook

**Policy:** `FREE_TIER_ONLY` · **Publishing Mode:** Review Mode Mandatory · **Current Active Backend:** `sqlite` (do NOT switch until every step below is `PASS`!)

---

## 1. Current Cutover Gate Status

Run the read-only preflight gate at any time:

```bash
node scripts/stage3/stage3d-preflight.mjs
# Use --strict in CI/CD to exit non-zero on any BLOCKED check
```

It never prints secret values, never connects to remote clouds, and never writes to SQLite.

---

## 2. External Resources Required From Operator

1. **Neon Managed PostgreSQL (Free Tier)**
   - Storage cap: `1 GB` · Compute cap: `100 CU-hours/month` · Egress: `5 GB/month`.
   - Enable **scale-to-zero** (`5 min` idle suspend) — always-on `0.25 CU` consumes `186 CU-hours/mo` and exceeds the Free Tier.
   - Copy **both** connection strings into your secret manager (never commit to git):
     - `DATABASE_URL` (pooled, `-pooler` endpoint with `?sslmode=require`)
     - `DATABASE_URL_DIRECT` (direct endpoint for migrations with `?sslmode=require`)
2. **Cloudflare R2 (Private Bucket Only)**
   - Free allowance: `10 GB-month`, `1M` Class A ops/mo, `10M` Class B ops/mo, `$0` egress.
   - **Billing caution:** Cloudflare requires a payment card on file and has **no hard billing cap**. Overages bill at `$0.0185/GB-mo`, `$4.50/M` Class A, `$0.36/M` Class B. Configure Cloudflare budget alerts and keep `resourceGuard.ts` hard limits active (`80%` warning, `100%` pause).
   - Keep public bucket access **disabled** (use presigned URLs only).
   - Set: `MEDIA_STORAGE_PROVIDER=r2`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION=auto`.
3. **Secrets & Signing Keys (Store Off-Container)**
   - `APP_SECRET` (`>= 32` random bytes, base64url). **Critical:** back up securely off-container before migrating OAuth tokens; never rotate without re-encrypting `platform_accounts` tokens.
   - `CRON_SIGNING_KEY_ID` (e.g., `k2026q4`) and `CRON_SIGNING_KEY_CURRENT` (`>= 32` random bytes). Keep `CRON_SIGNING_KEY_PREVIOUS` / `CRON_SIGNING_KEY_PREVIOUS_ID` during key rotation windows.
   - Set `GEMINI_MODEL` and `GEMINI_DAILY_REQUEST_LIMIT` explicitly for Free Tier protection.

---

## 3. Code Prerequisite Before Setting `DATA_BACKEND=postgres`

Even after Neon and R2 credentials are set, **do not flip `DATA_BACKEND=postgres`** until the remaining `679` synchronous `better-sqlite3` calls (including multiline `db\n.prepare` / `.exec` / `.transaction`) across `21` files are converted to the async `DbClient` interface (`server/db/client.ts`):

- **Fully converted to dual `Database | DbClient` (0 sync calls):** `server/services/analytics.ts`, `server/services/rag.ts`, `server/services/qualityGate.ts`, `server/services/research.ts`, `server/services/media.ts`
- **Partially converted (async paths converted; sync helpers remain for SQLite callers):** `server/services/connectivity.ts` (`checkConnectivity` converted; `4` sync calls left), `server/services/reports.ts` (`dispatchDailyReportForOwner` & `dispatchDueMorningReportsIST` converted; `7` sync calls left)
- **Remaining largest files:**
  - `server/app.ts` (320 calls)
  - `server/services/agent.ts` (63 calls)
  - `server/services/scheduler.ts` (61 calls)
  - `server/services/publishing.ts` (40 calls)
  - `server/services/oauth.ts` (34 calls)
  - `server/db.ts` (32 calls)
  - `server/services/workerQueue.ts` (30 calls)
  - `server/services/autopilot.ts` (23 calls)
  - Remaining smaller files (13 files, 76 calls total)

Run `node scripts/stage3/stage3d-preflight.mjs` to track `async_db_adapter_cutover` down to `0`.

---

## 4. Safe Migration Sequence (After Explicit Approval)

1. **Take a fresh consistent SQLite backup**
   ```bash
   node scripts/stage3/backup-sqlite.mjs
   ```
   Confirm the printed SHA-256 hash and copy the archive off-container.
2. **Dry-run & repair documented channel anomalies**
   ```bash
   # Inspect exact before/after diffs (read-only)
   node scripts/stage3/repair-channel-anomalies.mjs

   # Apply only after explicit approval, passing the verified backup SHA-256
   node scripts/stage3/repair-channel-anomalies.mjs --apply --confirm-backup-sha256=<BACKUP_SHA256>
   ```
3. **Apply PostgreSQL schema migrations (via `DATABASE_URL_DIRECT`)**
   - `migrations/pg/0001_initial_schema.sql` (33 tables, 35 indexes)
   - `migrations/pg/0002_stage3_controls.sql` (R2 tracking, `publish_approvals`, cron nonces, quotas, DLQ columns)
   - `migrations/pg/0003_sync_sequences.sql` (sequence high-water marks)
4. **Migrate SQLite data & media (dry-run first, then `--apply`)**
   ```bash
   node scripts/stage3/migrate-sqlite-to-neon.mjs
   node scripts/stage3/migrate-media-to-r2.mjs
   # After reviewing dry-run manifests:
   node scripts/stage3/migrate-sqlite-to-neon.mjs --apply
   node scripts/stage3/migrate-media-to-r2.mjs --apply
   node scripts/stage3/verify-migration.mjs
   ```
5. **Test `APP_SECRET` encryption/decryption across restart**
   ```bash
   node scripts/stage3/test-app-secret-crypto.mjs
   ```
6. **Verify live runtime**
   - Start API with `WORKER_MODE=external` and worker via `npx tsx worker.ts --once`.
   - Confirm `GET /api/ready` returns `200`, `GET /api/system/capabilities` reports `review_mode_mandatory: true`, and signed `POST /api/cron/tick` executes once and skips duplicate calls within the same 5-minute window.

---

## 5. Rollback Procedure (Keep SQLite Intact!)

1. Set `DATA_BACKEND=sqlite` and restart the service.
2. Verify `/api/ready` reports `data_backend: "sqlite"`.
3. If SQLite itself must be restored from backup, stop the server, restore the verified snapshot (which automatically unlinks stale `-wal` and `-shm` sidecars before atomic rename), and confirm checksums with `scripts/stage3/rollback-drill.mjs`.
4. Leave Neon and R2 snapshots intact for post-incident inspection before deleting anything.

---

## 6. Review Mode Guarantee

Live publishing (`publishToYouTube` and `publishToInstagramReel`) unconditionally requires:
- `confirmLive: true`
- `project.approval_status === 'approved'`
- `project.approved_by` is **not** an automated actor (`agent*`, `worker:*`, `system:*`, `cron:*`)
- A valid, non-expired, non-revoked human row in `publish_approvals` whose `content_sha256` matches the exact current `contentId`, `channelId`, `platform`, `title`, `caption_text`, `script`, and `rendered_path`.
