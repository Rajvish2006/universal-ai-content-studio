import net from 'node:net';
import tls from 'node:tls';
import type Database from 'better-sqlite3';
import { config, redactSecrets } from '../config.ts';
import { createNotification, nowIso } from '../db.ts';
import { asDbClient, type DbClient } from '../db/client.ts';
import { normalizeTimezone } from './timezone.ts';

export const DAILY_REPORT_TIMEZONE = 'Asia/Kolkata';
export const DAILY_REPORT_HOUR = 10;
export const DAILY_REPORT_MINUTE = 0;
export const DAILY_REPORT_CRON = '0 10 * * *';

export interface DailyReportDigest {
  reportDate: string;
  timezone: string;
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

let reportDispatchInFlight = false;

export function getDateStringInTimeZone(date: Date = new Date(), timezone = 'Asia/Kolkata'): string {
  const tz = normalizeTimezone(timezone, 'Asia/Kolkata');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value || '2026';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const d = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

export function getHourMinuteInTimeZone(
  date: Date = new Date(),
  timezone = 'Asia/Kolkata',
): { hour: number; minute: number } {
  const tz = normalizeTimezone(timezone, 'Asia/Kolkata');
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const rawHour = Number(parts.find((p) => p.type === 'hour')?.value || '0');
  return {
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(parts.find((p) => p.type === 'minute')?.value || '0'),
  };
}

export function getIstDateString(date: Date = new Date()): string {
  return getDateStringInTimeZone(date, 'Asia/Kolkata');
}

export function getIstHourMinute(date: Date = new Date()): { hour: number; minute: number } {
  return getHourMinuteInTimeZone(date, 'Asia/Kolkata');
}

export function buildDailyReportDigest(
  db: Database.Database,
  params: { ownerUid: string; tenantId?: string; reportDate?: string; timezone?: string },
): DailyReportDigest {
  const timezone = normalizeTimezone(params.timezone, 'Asia/Kolkata');
  const reportDate = params.reportDate || getDateStringInTimeZone(new Date(), timezone);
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
    `Daily Autonomous Channel Manager Report (${reportDate} · 10:00 AM ${timezone})`,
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

  const escapeHtml = (val: unknown): string =>
    String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const safeHttpUrl = (raw: string): string => {
    try {
      const parsed = new URL(String(raw || '').trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return escapeHtml(parsed.toString());
      }
      return '';
    } catch {
      return '';
    }
  };

  const safeReportDate = escapeHtml(reportDate);
  const safeTimezone = escapeHtml(timezone);
  const htmlBody = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:640px;margin:0 auto;padding:24px;background:#0b1020;color:#e2e8f0;border-radius:12px;">
      <h2 style="margin:0 0 8px;color:#ffffff;">Daily Channel Automation Report</h2>
      <p style="margin:0 0 20px;color:#94a3b8;font-size:13px;">Date: ${safeReportDate} · Schedule: 10:00 AM ${safeTimezone}</p>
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
              .map((p) => {
                const href = safeHttpUrl(p.platform_url);
                return `<li style="margin-bottom:6px;">[${escapeHtml(p.platform.toUpperCase())}] ${escapeHtml(p.title)} ${href ? `— <a href="${href}" style="color:#38bdf8;">View</a>` : ''}</li>`;
              })
              .join('')
          : '<li>No videos published in the last 24 hours.</li>'
      }</ul>
      <h3 style="margin:16px 0 8px;color:#f87171;">Failed / Attention Items</h3>
      <ul style="padding-left:18px;margin:0;">${
        failedRows.length > 0
          ? failedRows
              .map((f) => `<li>Job #${Number(f.id)} (${escapeHtml(f.job_type)}): ${escapeHtml(f.error.slice(0, 140))}</li>`)
              .join('')
          : '<li>All systems healthy — zero failed jobs.</li>'
      }</ul>
    </div>
  `.trim();

  return {
    reportDate,
    timezone,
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

export async function sendSmtpEmailRaw(params: {
  host: string;
  port: number;
  secure?: boolean;
  requireTls?: boolean;
  user: string;
  pass: string;
  from: string;
  to: string;
  subject: string;
  textBody: string;
  htmlBody: string;
}): Promise<void> {
  const useDirectTls = params.port === 465 || Boolean(params.secure);
  const requireTls = params.requireTls ?? (config.isProduction || config.smtpRequireTls);

  const redactSmtpMessage = (raw: string): string => {
    let out = redactSecrets(raw);
    const candidates = [
      params.user,
      params.pass,
      params.user ? Buffer.from(params.user, 'utf8').toString('base64') : '',
      params.pass ? Buffer.from(params.pass, 'utf8').toString('base64') : '',
    ].filter((v) => v && v.length >= 4);
    for (const secret of candidates) {
      out = out.split(secret).join('[REDACTED]');
    }
    return out;
  };

  await new Promise<void>((resolve, reject) => {
    const socket: net.Socket | tls.TLSSocket = useDirectTls
      ? tls.connect({
          host: params.host,
          port: params.port,
          servername: params.host,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
        })
      : net.connect({ host: params.host, port: params.port });

    let activeSock: net.Socket | tls.TLSSocket = socket;
    let isEncrypted = useDirectTls;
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
      reject(new Error(redactSmtpMessage(err.message)));
    };

    const sendLine = (line: string) => {
      activeSock.write(`${line}\r\n`);
    };

    const sanitizeHeader = (value: string): string => String(value || '').replace(/[\r\n\0]+/g, ' ').trim();
    const dotStuff = (body: string): string =>
      String(body || '')
        .replace(/\r?\n/g, '\r\n')
        .replace(/(^|\r\n)\./g, '$1..');

    const safeFrom = sanitizeHeader(params.from);
    const safeTo = sanitizeHeader(params.to);
    const safeSubject = sanitizeHeader(params.subject);

    const boundary = `b_${Date.now().toString(16)}`;
    const mimePayload = [
      `From: ${safeFrom}`,
      `To: ${safeTo}`,
      `Subject: ${safeSubject}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      dotStuff(params.textBody),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      '',
      dotStuff(params.htmlBody),
      '',
      `--${boundary}--`,
      '.',
    ].join('\r\n');

    const attachReader = (sock: net.Socket | tls.TLSSocket) => {
      sock.on('error', (err) => finishErr(err));
      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (!buffer.endsWith('\n')) return;
        const rawBlock = buffer;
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
          const supportsStartTls = /\bSTARTTLS\b/i.test(rawBlock);
          if (!useDirectTls && supportsStartTls) {
            step = 2;
            sendLine('STARTTLS');
          } else if (!useDirectTls && requireTls) {
            finishErr(
              new Error(
                'SMTP server does not advertise STARTTLS; refusing to transmit credentials over an unencrypted connection.',
              ),
            );
            return;
          } else {
            if (!isEncrypted && requireTls) {
              finishErr(new Error('Refusing to authenticate over an unencrypted SMTP connection.'));
              return;
            }
            step = 3;
            sendLine('AUTH LOGIN');
          }
        } else if (step === 2) {
          const upgraded = tls.connect(
            {
              socket: activeSock,
              servername: params.host,
              rejectUnauthorized: true,
              minVersion: 'TLSv1.2',
            },
            () => {
              if (!upgraded.encrypted || !upgraded.authorized) {
                finishErr(new Error('SMTP STARTTLS upgrade failed certificate or encryption verification.'));
                return;
              }
              isEncrypted = true;
              step = 3;
              sendLine('EHLO aichannelstudio.local');
            },
          );
          activeSock = upgraded;
          activeSock.setTimeout(15000, () => finishErr(new Error('SMTP TLS connection timed out.')));
          attachReader(upgraded);
        } else if (step === 3) {
          if (code === 250) {
            if (requireTls && !isEncrypted) {
              finishErr(new Error('Refusing to send AUTH LOGIN before TLS encryption is established.'));
              return;
            }
            sendLine('AUTH LOGIN');
            return;
          }
          if (requireTls && !isEncrypted) {
            finishErr(new Error('Refusing to send SMTP username before TLS encryption is established.'));
            return;
          }
          step = 4;
          sendLine(Buffer.from(params.user, 'utf8').toString('base64'));
        } else if (step === 4) {
          if (requireTls && !isEncrypted) {
            finishErr(new Error('Refusing to send SMTP password before TLS encryption is established.'));
            return;
          }
          step = 5;
          sendLine(Buffer.from(params.pass, 'utf8').toString('base64'));
        } else if (step === 5) {
          step = 6;
          sendLine(`MAIL FROM:<${sanitizeHeader(params.from).replace(/.*</, '').replace(/>.*/, '').trim()}>`);
        } else if (step === 6) {
          step = 7;
          sendLine(`RCPT TO:<${sanitizeHeader(params.to).replace(/[<>]/g, '').trim()}>`);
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

export type ReportDeliveryMode = 'resend' | 'smtp' | 'in_app';

export function getConfiguredReportDeliveryMode(): ReportDeliveryMode {
  if (config.resendApiKey) return 'resend';
  if (config.smtpHost && config.smtpUser && config.smtpPass) return 'smtp';
  return 'in_app';
}

export async function deliverReportEmail(params: {
  recipientEmail: string;
  digest: DailyReportDigest;
  allowInAppFallback?: boolean;
  fetchFn?: typeof fetch;
}): Promise<{ provider: 'resend' | 'smtp' | 'in_app'; messageId: string }> {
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
      secure: config.smtpSecure,
      requireTls: config.isProduction || config.smtpRequireTls,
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

  if (params.allowInAppFallback !== false) {
    return { provider: 'in_app', messageId: `in_app_${Date.now()}` };
  }

  throw Object.assign(
    new Error('Email delivery requires RESEND_API_KEY or SMTP_HOST/SMTP_USER/SMTP_PASS configured on server.'),
    { status: 422 },
  );
}

export async function dispatchDailyReportForOwner(
  db: Database.Database | DbClient,
  params: {
    ownerUid: string;
    tenantId?: string;
    recipientEmail?: string;
    reportDate?: string;
    timezone?: string;
    force?: boolean;
    dryRun?: boolean;
    fetchFn?: typeof fetch;
  },
): Promise<{
  status: 'sent' | 'stored_in_app' | 'duplicate_skipped' | 'locked_skipped' | 'preview' | 'failed';
  deliveryStatus?: string;
  reportDate: string;
  timezone: string;
  recipientEmail: string;
  provider?: string;
  digest: DailyReportDigest;
  error?: string;
}> {
  if ('dialect' in db) {
    throw Object.assign(new Error('Daily report digest builder requires SQLite adapter until buildDailyReportDigest async migration completes.'), { status: 501 });
  }
  const client = asDbClient(db);
  const settingsRow = await client.get<{ timezone?: string; report_email?: string }>(
    'SELECT timezone, report_email FROM user_settings WHERE owner_uid = ?',
    [params.ownerUid],
  );
  const timezone = normalizeTimezone(params.timezone || settingsRow?.timezone, 'Asia/Kolkata');
  const reportDate = params.reportDate || getDateStringInTimeZone(new Date(), timezone);
  const userRow = await client.get<{ email?: string }>(
    'SELECT email FROM users WHERE uid = ?',
    [params.ownerUid],
  );
  const deliveryMode = getConfiguredReportDeliveryMode();
  const recipientEmail = (
    params.recipientEmail ||
    settingsRow?.report_email ||
    config.reportRecipientEmail ||
    userRow?.email ||
    (deliveryMode === 'in_app' ? 'in-app-cloud-digest' : '')
  ).trim();

  const digest = buildDailyReportDigest(db, {
    ownerUid: params.ownerUid,
    tenantId: params.tenantId,
    reportDate,
    timezone,
  });

  if (params.dryRun) {
    return {
      status: 'preview',
      deliveryStatus: 'generated',
      reportDate,
      timezone,
      recipientEmail,
      provider: deliveryMode,
      digest,
    };
  }

  if (!recipientEmail && deliveryMode !== 'in_app') {
    throw Object.assign(new Error('No recipient email configured for daily reports.'), { status: 422 });
  }
  const effectiveRecipient = recipientEmail || 'in-app-cloud-digest';
  const ts = nowIso();
  const staleLockIso = new Date(Date.now() - 5 * 60_000).toISOString();

  // Atomic DB claim prevents concurrent duplicate dispatches for the same (owner_uid, report_date),
  // including first-time inserts under PostgreSQL READ COMMITTED isolation.
  const claim = await client.transaction(async (tx): Promise<'claimed' | 'already_done' | 'locked'> => {
    const insertSql =
      tx.dialect === 'postgres'
        ? `INSERT INTO daily_reports (
             tenant_id, owner_uid, report_date, timezone, recipient_email, subject,
             summary_json, delivery_status, delivery_provider, attempts, locked_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', 1, ?, ?, ?)
           ON CONFLICT (owner_uid, report_date) DO NOTHING`
        : `INSERT OR IGNORE INTO daily_reports (
             tenant_id, owner_uid, report_date, timezone, recipient_email, subject,
             summary_json, delivery_status, delivery_provider, attempts, locked_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', 1, ?, ?, ?)`;

    const inserted = await tx.run(insertSql, [
      params.tenantId || digest.tenantId,
      params.ownerUid,
      reportDate,
      timezone,
      effectiveRecipient,
      digest.subject,
      '{}',
      ts,
      ts,
      ts,
    ]);
    if (inserted.changes > 0) {
      return 'claimed';
    }

    const selectSql =
      tx.dialect === 'postgres'
        ? 'SELECT id, delivery_status, locked_at, attempts FROM daily_reports WHERE owner_uid = ? AND report_date = ? LIMIT 1 FOR UPDATE'
        : 'SELECT id, delivery_status, locked_at, attempts FROM daily_reports WHERE owner_uid = ? AND report_date = ? LIMIT 1';
    const existing = await tx.get<{ id: number; delivery_status: string; locked_at: string | null; attempts: number }>(
      selectSql,
      [params.ownerUid, reportDate],
    );
    if (!existing) {
      return 'locked';
    }

    if (['sent', 'delivered', 'stored_in_app'].includes(existing.delivery_status) && !params.force) {
      return 'already_done';
    }
    if (existing.delivery_status === 'pending' && existing.locked_at && existing.locked_at >= staleLockIso && !params.force) {
      return 'locked';
    }
    await tx.run(
      `UPDATE daily_reports
       SET delivery_status = 'pending',
           locked_at = ?,
           attempts = attempts + 1,
           updated_at = ?
       WHERE id = ?`,
      [ts, ts, existing.id],
    );
    return 'claimed';
  });

  if (claim === 'already_done') {
    return {
      status: 'duplicate_skipped',
      reportDate,
      timezone,
      recipientEmail: effectiveRecipient,
      digest,
    };
  }
  if (claim === 'locked') {
    return {
      status: 'locked_skipped',
      reportDate,
      timezone,
      recipientEmail: effectiveRecipient,
      digest,
    };
  }

  try {
    const delivered = await deliverReportEmail({
      recipientEmail: effectiveRecipient,
      digest,
      allowInAppFallback: true,
      fetchFn: params.fetchFn,
    });
    const finalStatus: 'sent' | 'stored_in_app' = delivered.provider === 'in_app' ? 'stored_in_app' : 'sent';
    const doneTs = nowIso();

    await client.run(
      `UPDATE daily_reports
       SET tenant_id = ?,
           timezone = ?,
           recipient_email = ?,
           subject = ?,
           summary_json = ?,
           delivery_status = ?,
           delivery_provider = ?,
           error_message = NULL,
           locked_at = NULL,
           sent_at = ?,
           updated_at = ?
       WHERE owner_uid = ? AND report_date = ?`,
      [
        params.tenantId || digest.tenantId,
        timezone,
        effectiveRecipient,
        digest.subject,
        JSON.stringify({
          publishedCount: digest.publishedCount,
          draftsCount: digest.draftsCount,
          readyCount: digest.readyCount,
          failedJobsCount: digest.failedJobsCount,
          qualityBlockedCount: digest.qualityBlockedCount,
          usageUnits: digest.usageUnits,
          onlineWorkers: digest.onlineWorkers,
          totalWorkers: digest.totalWorkers,
          publishedItems: digest.publishedItems.slice(0, 15),
          failedItems: digest.failedItems.slice(0, 15),
          textBody: digest.textBody.slice(0, 8000),
        }),
        finalStatus,
        delivered.provider,
        finalStatus === 'sent' ? doneTs : null,
        doneTs,
        params.ownerUid,
        reportDate,
      ],
    );

    createNotification(db, {
      ownerUid: params.ownerUid,
      tenantId: params.tenantId,
      severity: 'info',
      category: 'daily_report',
      title:
        finalStatus === 'stored_in_app'
          ? `Daily 10:00 AM ${timezone} In-App Digest ready`
          : `Daily 10:00 AM ${timezone} Report emailed`,
      message:
        finalStatus === 'stored_in_app'
          ? `Stored inside Studio (no email provider configured): ${digest.publishedCount} published, ${digest.readyCount} ready, ${digest.failedJobsCount} failed.`
          : `Delivered via ${delivered.provider} to ${effectiveRecipient} (${digest.publishedCount} published, ${digest.failedJobsCount} failed).`,
    });

    return {
      status: finalStatus,
      deliveryStatus: finalStatus,
      reportDate,
      timezone,
      recipientEmail: effectiveRecipient,
      provider: delivered.provider,
      digest,
    };
  } catch (err) {
    const msg = redactSecrets(err);
    await client.run(
      `UPDATE daily_reports
       SET delivery_status = 'failed',
           error_message = ?,
           summary_json = ?,
           locked_at = NULL,
           updated_at = ?
       WHERE owner_uid = ? AND report_date = ?`,
      [
        msg.slice(0, 500),
        JSON.stringify({
          publishedCount: digest.publishedCount,
          readyCount: digest.readyCount,
          draftsCount: digest.draftsCount,
          failedJobsCount: digest.failedJobsCount,
        }),
        nowIso(),
        params.ownerUid,
        reportDate,
      ],
    );
    return {
      status: 'failed',
      deliveryStatus: 'failed',
      reportDate,
      timezone,
      recipientEmail: effectiveRecipient,
      digest,
      error: msg,
    };
  }
}

export async function dispatchDueMorningReportsIST(
  db: Database.Database | DbClient,
  nowDate: Date = new Date(),
  options?: { maxRetries?: number },
): Promise<number> {
  if (('dialect' in db ? false : !db.open) || reportDispatchInFlight) return 0;
  reportDispatchInFlight = true;
  const maxRetries = Math.max(1, Math.min(5, options?.maxRetries ?? 3));
  const client = asDbClient(db);

  try {
    const owners = await client.all<{ uid: string; timezone: string; target_email: string }>(
      `SELECT u.uid,
              COALESCE(NULLIF(TRIM(us.timezone), ''), 'Asia/Kolkata') AS timezone,
              COALESCE(NULLIF(TRIM(us.report_email), ''), NULLIF(TRIM(u.email), ''), 'in-app-cloud-digest') AS target_email
       FROM users u
       LEFT JOIN user_settings us ON us.owner_uid = u.uid
       WHERE COALESCE(us.daily_report_enabled, 1) = 1
       LIMIT 50`,
    );

    let sentCount = 0;
    for (const owner of owners) {
      const tz = normalizeTimezone(owner.timezone, DAILY_REPORT_TIMEZONE);
      const { hour } = getHourMinuteInTimeZone(nowDate, tz);
      if (hour < DAILY_REPORT_HOUR) continue;

      const reportDate = getDateStringInTimeZone(nowDate, tz);
      const existing = await client.get<{ delivery_status: string; attempts: number }>(
        'SELECT delivery_status, attempts FROM daily_reports WHERE owner_uid = ? AND report_date = ? LIMIT 1',
        [owner.uid, reportDate],
      );

      if (existing) {
        if (['sent', 'delivered', 'stored_in_app', 'pending', 'skipped'].includes(existing.delivery_status)) {
          continue;
        }
        if (existing.delivery_status === 'failed' && existing.attempts >= maxRetries) {
          continue;
        }
      }

      const res = await dispatchDailyReportForOwner(db, {
        ownerUid: owner.uid,
        recipientEmail: owner.target_email,
        reportDate,
        timezone: tz,
      });
      if (res.status === 'sent' || res.status === 'stored_in_app') sentCount++;
    }
    return sentCount;
  } finally {
    reportDispatchInFlight = false;
  }
}
