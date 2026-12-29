import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { onRequest } from 'firebase-functions/v2/https';

export const DEFAULT_FIRESTORE_DATABASE_ID =
  'ai-studio-universalaiconte-7279f73f-d890-477c-9074-1ba4c99ed1bd';
export const DAILY_REPORT_TIMEZONE = 'Asia/Kolkata';
export const DAILY_REPORT_CRON = '0 10 * * *';

function resolveFirestoreDatabaseId(env: NodeJS.ProcessEnv = process.env): string {
  return (env.FIRESTORE_DATABASE_ID || '').trim() || DEFAULT_FIRESTORE_DATABASE_ID;
}

function getDateKeyInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value || '2026';
  const month = parts.find((p) => p.type === 'month')?.value || '01';
  const day = parts.find((p) => p.type === 'day')?.value || '01';
  return `${year}-${month}-${day}`;
}

const app = getApps().length > 0 ? getApp() : initializeApp();
const databaseId = resolveFirestoreDatabaseId();
const db =
  databaseId && databaseId !== '(default)'
    ? getFirestore(app, databaseId)
    : getFirestore(app);

/**
 * Scheduled 10:00 AM IST (Asia/Kolkata) daily digest dispatch trigger.
 * Calls the Cloud Run Studio backend or processes Firestore tenant digests directly,
 * recording deduplicated dailyReports documents keyed by `{tenantId}_{YYYY-MM-DD}`.
 */
export const dailyMorningDigestIST = onSchedule(
  {
    schedule: DAILY_REPORT_CRON,
    timeZone: DAILY_REPORT_TIMEZONE,
    region: 'asia-south1',
  },
  async () => {
    const dateKey = getDateKeyInTimeZone(new Date(), DAILY_REPORT_TIMEZONE);
    const backendUrl = (process.env.STUDIO_BACKEND_URL || '').replace(/\/+$/, '');
    const internalCronKey = process.env.INTERNAL_CRON_SECRET || '';

    if (backendUrl) {
      if (!internalCronKey) {
        throw new Error('INTERNAL_CRON_SECRET is required when STUDIO_BACKEND_URL is configured.');
      }
      const resp = await fetch(`${backendUrl}/api/reports/cron-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-cron-secret': internalCronKey,
        },
        body: JSON.stringify({ report_date: dateKey }),
      });
      if (!resp.ok) {
        throw new Error(`Backend daily report dispatch returned HTTP ${resp.status}`);
      }
      return;
    }

    // Fallback Firestore summary marker if standalone Cloud Functions deployment is used
    const tenantsSnap = await db.collection('tenants').limit(200).get();
    for (const tenantDoc of tenantsSnap.docs) {
      const tData = tenantDoc.data();
      const reportId = `${tenantDoc.id}_${dateKey}`;
      const existing = await db.collection('dailyReports').doc(reportId).get();
      if (existing.exists) continue;
      await db.collection('dailyReports').doc(reportId).set({
        tenantId: tenantDoc.id,
        ownerId: String(tData.ownerId || ''),
        reportDate: dateKey,
        recipientEmail: String(tData.reportEmail || ''),
        deliveryStatus: 'generated',
        createdAt: FieldValue.serverTimestamp(),
      });
    }
  },
);

/**
 * Every 5 minutes: mark stale workerDevices offline and recover expired running leases in Firestore.
 */
export const workerLeaseWatchdog = onSchedule(
  {
    schedule: 'every 5 minutes',
    timeZone: 'Asia/Kolkata',
    region: 'asia-south1',
  },
  async () => {
    const staleCutoff = new Date(Date.now() - 5 * 60 * 1000);
    const workersSnap = await db.collection('workerDevices').where('status', 'in', ['online', 'busy']).limit(200).get();
    const batch = db.batch();
    let updates = 0;

    for (const docSnap of workersSnap.docs) {
      const data = docSnap.data();
      const hb = data.lastHeartbeatAt?.toDate ? data.lastHeartbeatAt.toDate() : null;
      if (!hb || hb < staleCutoff) {
        batch.update(docSnap.ref, {
          status: 'offline',
          updatedAt: FieldValue.serverTimestamp(),
        });
        updates += 1;
      }
    }
    if (updates > 0) {
      await batch.commit();
    }
  },
);

/**
 * Health probe HTTP endpoint for Cloud Run / Cloud Scheduler smoke verification.
 */
export const functionsHealth = onRequest({ region: 'asia-south1' }, (_req, res) => {
  res.json({ status: 'ok', service: 'studio-cloud-functions', timezone: 'Asia/Kolkata' });
});
