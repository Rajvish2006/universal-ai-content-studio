import net from 'node:net';
import tls from 'node:tls';
import type Database from 'better-sqlite3';
import { config, redactSecrets } from '../config.ts';
import { createNotification, nowIso } from '../db.ts';

export interface DailyReportDigest {
  reportDate: string;
  timezone: 'Asia/Kolkata';
  ownerUid: string;
  tenantId: string;
  publishedCount: number;
  draftsCount: number;
  readyCount: number;
  failedJobsCount: number;
  qualityBlockedCount: number;
  usageUnits: number;
  onlineWorkers: number;
  totalWorkers: number;
  publishedItems: Array<{ title: string; platform: string; url: string; publishedAt: string }>;
  failedItems: Array<{ jobId: number; jobType: string; error: string }>;
  subject: string;
  textBody: string;
  htmlBody: string;
}

export function getIstDateString(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value || '2026';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const d = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

export function getIstHourMinute(date: Date = new Date()): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  return {
    hour: Number(parts.find((p) => p.type === 'hour')?.value || '0'),
    minute: Number(parts.find((p) => p.type === 'minute')?.value || '0'),
  };
}

export function buildDailyReportDigest(
  db: Database.Database,
  params: { ownerUid: string; tenantId?: string; reportDate?: string },
): DailyReportDigest {
  const reportDate = params.reportDate || getIstDateString();
  const sinceIso = new Date(Date.now() - 24 * 3_600_000).toISOString();

  const publishedRows = db
    .prepare(
      `SELECT pp.platform, pp.platform_url, pp.published_at, COALESCE(cp.title, 'Published Video') as title
       FROM published_posts pp
       LEFT JOIN content_projects cp ON cp.id = pp.content_id
       WHERE pp.owner_uid = ? AND pp.published_at >= ?
       ORDER BY pp.published_at DESC LIMIT 25`,
    )
    .all(params.ownerUid, sinceIso) as Array<{
    platform: string;
    platform_url: string;
    published_at: string;
    title: string;
  }>;

  const failedRows = db
    .prepare(
      `SELECT id, job_type, COALESCE(error, 'Unknown failure') as error
       FROM publishing_jobs
       WHERE owner_uid = ? AND status = 'failed' AND updated_at >= ?
       ORDER BY updated_at DESC LIMIT 20`,
    )
    .all(params.ownerUid, sinceIso) as Array<{ id: number; job_type: string; error: string }>;

  const draftsCount = (
    db
      .prepare("SELECT COUNT(*) as c FROM content_projects WHERE owner_uid = ? AND status = 'draft'")
      .get(params.ownerUid) as { c: number }
  ).c;

  const readyCount = (
    db
      .prepare("SELECT COUNT(*) as c FROM content_projects WHERE owner_uid = ? AND status = 'ready'")
      .get(params.ownerUid) as { c: number }
  ).c;

  const qualityBlockedCount = (
    db
      .prepare("SELECT COUNT(*) as c FROM content_projects WHERE owner_uid = ? AND quality_checked = 0 AND updated_at >= ?")
      .get(params.ownerUid, sinceIso) as { c: number }
  ).c;

  const usageUnits = Number(
    (
      db
        .prepare('SELECT COALESCE(SUM(units), 0) as total FROM usage_ledger WHERE owner_uid = ? AND created_at >= ?')
        .get(params.ownerUid, sinceIso) as { total: number }
    ).total || 0,
  );

  const workerRows = db
    .prepare("SELECT status, last_heartbeat_at FROM worker_devices WHERE owner_uid = ? AND status != 'revoked'")
    .all(params.ownerUid) as Array<{ status: string; last_heartbeat_at: string | null }>;
  const fiveMinAgo = Date.now() - 5 * 60_000;
  const onlineWorkers = workerRows.filter(
    (w) => w.last_heartbeat_at && Date.parse(w.last_heartbeat_at) >= fiveMinAgo,
  ).length;

  const subject = `[AI Channel Manager] Daily Report · ${reportDate} (${publishedRows.length} published, ${failedRows.length} failed)`;

  const publishedText =
    publishedRows.length > 0
      ? publishedRows.map((p) => `- [${p.platform.toUpperCase()}] ${p.title}: ${p.platform_url || 'Uploaded'}`).join('\n')
      : '- No videos published in the last 24 hours.';
  const failedText =
    failedRows.length > 0
      ? failedRows.map((f) => `- Job #${f.id} (${f.job_type}): ${f.error.slice(0, 140)}`).join('\n')
      : '- Zero failed jobs.';

  const textBody = [
    `Daily Autonomous Channel Manager Report (${reportDate} · 10:00 AM IST)`,
    '',
    `Summary (Last 24h):`,
    `- Published videos: ${publishedRows.length}`,
    `- Drafts in review: ${draftsCount}`,
    `- Rendered & ready: ${readyCount}`,
    `- Quality Gate blocked: ${qualityBlockedCount}`,
    `- Failed jobs: ${failedRows.length}`,
    `- AI & Publish usage units: ${usageUnits}`,
    `- Local Windows Workers online: ${onlineWorkers}/${workerRows.length}`,
    '',
    'Published Today:',
    publishedText,
    '',
    'Failures / Action Needed:',
    failedText,
  ].join('\n');

  const htmlBody = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:640px;margin:0 auto;padding:24px;background:#0b1020;color:#e2e8f0;border-radius:12px;">
      <h2 style="margin:0 0 8px;color:#ffffff;">Daily Channel Automation Report</h2>
      <p style="margin:0 0 20px;color:#94a3b8;font-size:13px;">Date: ${reportDate} · Schedule: 10:00 AM IST</p>
      <table style="width:100%;border-collapse:collapse;margin-bottom:20px;">
        <tr>
          <td style="padding:10px;background:#111827;border:1px solid #1f2937;"><strong>Published (24h)</strong><br/>${publishedRows.length}</td>
          <td style="padding:10px;background:#111827;border:1px solid #1f2937;"><strong>Ready Queue</strong><br/>${readyCount}</td>
          <td style="padding:10px;background:#111827;border:1px solid #1f2937;"><strong>Failed Jobs</strong><br/>${failedRows.length}</td>
          <td style="padding:10px;background:#111827;border:1px solid #1f2937;"><strong>Workers Online</strong><br/>${onlineWorkers}/${workerRows.length}</td>
        </tr>
      </table>
      <h3 style="margin:16px 0 8px;color:#38bdf8;">Published Videos</h3>
      <ul style="padding-left:18px;margin:0 0 16px;">${
        publishedRows.length > 0
          ? publishedRows
              .map(
                (p) =>
                  `<li style="margin-bottom:6px;">[${p.platform.toUpperCase()}] ${p.title} ${p.platform_url ? `— <a href="${p.platform_url}" style="color:#38bdf8;">View</a>` : ''}</li>`,
              )
              .join('')
          : '<li>No videos published in the last 24 hours.</li>'
      }</ul>
      <h3 style="margin:16px 0 8px;color:#f87171;">Failed / Attention Items</h3>
      <ul style="padding-left:18px;margin:0;">${
        failedRows.length > 0
          ? failedRows.map((f) => `<li>Job #${f.id} (${f.job_type}): ${f.error.slice(0, 140)}</li>`).join('')
          : '<li>All systems healthy — zero failed jobs.</li>'
      }</ul>
    </div>
  `.trim();

  return {
    reportDate,
    timezone: 'Asia/Kolkata',
    ownerUid: params.ownerUid,
    tenantId: params.tenantId || '',
    publishedCount: publishedRows.length,
    draftsCount,
    readyCount,
    failedJobsCount: failedRows.length,
    qualityBlockedCount,
    usageUnits,
    onlineWorkers,
    totalWorkers: workerRows.length,
    publishedItems: publishedRows.map((r) => ({
      title: r.title,
      platform: r.platform,
      url: r.platform_url || '',
      publishedAt: r.published_at,
    })),
    failedItems: failedRows.map((f) => ({
      jobId: f.id,
      jobType: f.job_type,
      error: f.error,
    })),
    subject,
    textBody,
    htmlBody,
  };
}

async function sendSmtpEmailRaw(params: {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  to: string;
  subject: string;
  textBody: string;
  htmlBody: string;
}): Promise<void> {
  const useDirectTls = params.port === 465;

  await new Promise<void>((resolve, reject) => {
    const socket: net.Socket | tls.TLSSocket = useDirectTls
      ? tls.connect({ host: params.host, port: params.port, rejectUnauthorized: true })
      : net.connect({ host: params.host, port: params.port });

    let activeSock: net.Socket | tls.TLSSocket = socket;
    let settled = false;
    let step = 0;
    let buffer = '';

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        activeSock.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };

    const sendLine = (line: string) => {
      activeSock.write(`${line}\r\n`);
    };

    const boundary = `b_${Date.now().toString(16)}`;
    const mimePayload = [
      `From: ${params.from}`,
      `To: ${params.to}`,
      `Subject: ${params.subject}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      params.textBody,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      '',
      params.htmlBody,
      '',
      `--${boundary}--`,
      '.',
    ].join('\r\n');

    const attachReader = (sock: net.Socket | tls.TLSSocket) => {
      sock.on('error', (err) => finishErr(err));
      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (!buffer.endsWith('\n')) return;
        const lines = buffer.trim().split(/\r?\n/);
        const last = lines[lines.length - 1] || '';
        if (last.length >= 4 && last[3] === '-') return; // multiline SMTP response continues
        buffer = '';

        const code = Number.parseInt(last.slice(0, 3), 10);
        if (!Number.isFinite(code) || code >= 400) {
          finishErr(new Error(`SMTP error at step ${step}: ${last}`));
          return;
        }

        if (step === 0) {
          step = 1;
          sendLine('EHLO aichannelstudio.local');
        } else if (step === 1) {
          if (!useDirectTls && last.toUpperCase().includes('STARTTLS')) {
            step = 2;
            sendLine('STARTTLS');
          } else {
            step = 3;
            sendLine('AUTH LOGIN');
          }
        } else if (step === 2) {
          const upgraded = tls.connect({ socket: activeSock, servername: params.host, rejectUnauthorized: true });
          activeSock = upgraded;
          attachReader(upgraded);
          step = 3;
          sendLine('EHLO aichannelstudio.local');
        } else if (step === 3) {
          if (code === 250) {
            sendLine('AUTH LOGIN');
            return;
          }
          step = 4;
          sendLine(Buffer.from(params.user, 'utf8').toString('base64'));
        } else if (step === 4) {
          step = 5;
          sendLine(Buffer.from(params.pass, 'utf8').toString('base64'));
        } else if (step === 5) {
          step = 6;
          sendLine(`MAIL FROM:<${params.from.replace(/.*</, '').replace(/>.*/, '').trim()}>`);
        } else if (step === 6) {
          step = 7;
          sendLine(`RCPT TO:<${params.to.trim()}>`);
        } else if (step === 7) {
          step = 8;
          sendLine('DATA');
        } else if (step === 8) {
          step = 9;
          sendLine(mimePayload);
        } else if (step === 9) {
          step = 10;
          sendLine('QUIT');
          if (!settled) {
            settled = true;
            activeSock.end();
            resolve();
          }
        }
      });
    };

    activeSock.setTimeout(15000, () => finishErr(new Error('SMTP connection timed out.')));
    attachReader(activeSock);
  });
}

export async function deliverReportEmail(params: {
  recipientEmail: string;
  digest: DailyReportDigest;
  fetchFn?: typeof fetch;
}): Promise<{ provider: 'resend' | 'smtp'; messageId: string }> {
  const fetchFn = params.fetchFn || fetch;

  if (config.resendApiKey) {
    const res = await fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: config.smtpFrom || 'AI Channel Studio <onboarding@resend.dev>',
        to: [params.recipientEmail],
        subject: params.digest.subject,
        text: params.digest.textBody,
        html: params.digest.htmlBody,
      }),
    });
    if (!res.ok) {
      const errText = redactSecrets(await res.text().catch(() => ''));
      throw new Error(`Resend API error (${res.status}): ${errText.slice(0, 220)}`);
    }
    const json = (await res.json().catch(() => ({}))) as { id?: string };
    return { provider: 'resend', messageId: json.id || `resend_${Date.now()}` };
  }

  if (config.smtpHost && config.smtpUser && config.smtpPass) {
    await sendSmtpEmailRaw({
      host: config.smtpHost,
      port: config.smtpPort || 587,
      user: config.smtpUser,
      pass: config.smtpPass,
      from: config.smtpFrom || config.smtpUser,
      to: params.recipientEmail,
      subject: params.digest.subject,
      textBody: params.digest.textBody,
      htmlBody: params.digest.htmlBody,
    });
    return { provider: 'smtp', messageId: `smtp_${Date.now()}` };
  }

  throw Object.assign(
    new Error('Email delivery requires RESEND_API_KEY or SMTP_HOST/SMTP_USER/SMTP_PASS configured on server.'),
    { status: 422 },
  );
}

export async function dispatchDailyReportForOwner(
  db: Database.Database,
  params: {
    ownerUid: string;
    tenantId?: string;
    recipientEmail?: string;
    reportDate?: string;
    force?: boolean;
    dryRun?: boolean;
    fetchFn?: typeof fetch;
  },
): Promise<{
  status: 'sent' | 'duplicate_skipped' | 'preview' | 'failed';
  reportDate: string;
  recipientEmail: string;
  provider?: string;
  digest: DailyReportDigest;
  error?: string;
}> {
  const reportDate = params.reportDate || getIstDateString();
  const userRow = db
    .prepare('SELECT email FROM users WHERE uid = ?')
    .get(params.ownerUid) as { email?: string } | undefined;
  const recipientEmail = (
    params.recipientEmail ||
    config.reportRecipientEmail ||
    userRow?.email ||
    ''
  ).trim();

  const digest = buildDailyReportDigest(db, {
    ownerUid: params.ownerUid,
    tenantId: params.tenantId,
    reportDate,
  });

  if (params.dryRun) {
    return {
      status: 'preview',
      reportDate,
      recipientEmail,
      digest,
    };
  }

  const existing = db
    .prepare("SELECT id, delivery_status FROM daily_reports WHERE owner_uid = ? AND report_date = ? AND delivery_status = 'sent'")
    .get(params.ownerUid, reportDate) as { id: number; delivery_status: string } | undefined;

  if (existing && !params.force) {
    return {
      status: 'duplicate_skipped',
      reportDate,
      recipientEmail,
      digest,
    };
  }

  if (!recipientEmail) {
    throw Object.assign(new Error('No recipient email configured for daily reports.'), { status: 422 });
  }

  const ts = nowIso();
  try {
    const delivered = await deliverReportEmail({
      recipientEmail,
      digest,
      fetchFn: params.fetchFn,
    });

    db.prepare(
      `INSERT INTO daily_reports (
         tenant_id, owner_uid, report_date, timezone, recipient_email, subject,
         summary_json, delivery_status, delivery_provider, sent_at, created_at
       ) VALUES (?, ?, ?, 'Asia/Kolkata', ?, ?, ?, 'sent', ?, ?, ?)
       ON CONFLICT(owner_uid, report_date) DO UPDATE SET
         recipient_email = excluded.recipient_email,
         subject = excluded.subject,
         summary_json = excluded.summary_json,
         delivery_status = 'sent',
         delivery_provider = excluded.delivery_provider,
         error_message = NULL,
         sent_at = excluded.sent_at`,
    ).run(
      params.tenantId || digest.tenantId,
      params.ownerUid,
      reportDate,
      recipientEmail,
      digest.subject,
      JSON.stringify({
        publishedCount: digest.publishedCount,
        draftsCount: digest.draftsCount,
        readyCount: digest.readyCount,
        failedJobsCount: digest.failedJobsCount,
        qualityBlockedCount: digest.qualityBlockedCount,
        usageUnits: digest.usageUnits,
      }),
      delivered.provider,
      ts,
      ts,
    );

    createNotification(db, {
      ownerUid: params.ownerUid,
      tenantId: params.tenantId,
      severity: 'info',
      category: 'daily_report',
      title: `Daily 10:00 AM IST Report sent`,
      message: `Delivered to ${recipientEmail} (${digest.publishedCount} published, ${digest.failedJobsCount} failed).`,
    });

    return {
      status: 'sent',
      reportDate,
      recipientEmail,
      provider: delivered.provider,
      digest,
    };
  } catch (err) {
    const msg = redactSecrets(err);
    db.prepare(
      `INSERT INTO daily_reports (
         tenant_id, owner_uid, report_date, timezone, recipient_email, subject,
         summary_json, delivery_status, error_message, created_at
       ) VALUES (?, ?, ?, 'Asia/Kolkata', ?, ?, ?, 'failed', ?, ?)
       ON CONFLICT(owner_uid, report_date) DO UPDATE SET
         delivery_status = 'failed',
         error_message = excluded.error_message`,
    ).run(
      params.tenantId || digest.tenantId,
      params.ownerUid,
      reportDate,
      recipientEmail,
      digest.subject,
      JSON.stringify({ publishedCount: digest.publishedCount, failedJobsCount: digest.failedJobsCount }),
      msg.slice(0, 500),
      ts,
    );
    return {
      status: 'failed',
      reportDate,
      recipientEmail,
      digest,
      error: msg,
    };
  }
}

export async function dispatchDueMorningReportsIST(
  db: Database.Database,
  nowDate: Date = new Date(),
): Promise<number> {
  if (!db.open) return 0;
  if (!config.resendApiKey && !(config.smtpHost && config.smtpUser && config.smtpPass)) {
    return 0;
  }

  const { hour } = getIstHourMinute(nowDate);
  if (hour < 10) return 0;

  const reportDate = getIstDateString(nowDate);
  const owners = db
    .prepare(
      `SELECT u.uid, u.email
       FROM users u
       WHERE u.email IS NOT NULL AND u.email != ''
         AND NOT EXISTS (
           SELECT 1 FROM daily_reports dr
           WHERE dr.owner_uid = u.uid AND dr.report_date = ? AND dr.delivery_status = 'sent'
         )
       LIMIT 20`,
    )
    .all(reportDate) as Array<{ uid: string; email: string }>;

  let sentCount = 0;
  for (const owner of owners) {
    const res = await dispatchDailyReportForOwner(db, {
      ownerUid: owner.uid,
      recipientEmail: owner.email,
      reportDate,
    });
    if (res.status === 'sent') sentCount++;
  }
  return sentCount;
}
