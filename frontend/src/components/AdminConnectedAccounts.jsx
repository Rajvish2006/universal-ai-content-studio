import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  FileText,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Unlink,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api';

function formatDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getHealthBadge(healthStatus) {
  switch (healthStatus) {
    case 'healthy':
      return { cls: 'ok', label: 'Healthy', icon: CheckCircle2 };
    case 'attention':
      return { cls: 'warn', label: 'Attention', icon: AlertTriangle };
    case 'error':
      return { cls: 'warn', label: 'Error', icon: XCircle };
    default:
      return { cls: 'info', label: 'Disconnected', icon: Unlink };
  }
}

function safeParseDetails(jsonStr) {
  if (!jsonStr) return '';
  try {
    const obj = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
    return Object.entries(obj)
      .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
      .join(' · ');
  } catch {
    return String(jsonStr);
  }
}

export default function AdminConnectedAccounts({ showToast, setError }) {
  const [subtab, setSubtab] = useState('accounts');

  // Connected accounts state
  const [accounts, setAccounts] = useState([]);
  const [summary, setSummary] = useState({
    total: 0,
    connected: 0,
    healthy: 0,
    attention: 0,
    disconnected: 0,
    youtube: 0,
    instagram: 0,
  });
  const [platformFilter, setPlatformFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [healthResults, setHealthResults] = useState({});
  const [actionBusyId, setActionBusyId] = useState(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(null);

  // Data deletions state
  const [deletions, setDeletions] = useState([]);
  const [deletionsLoading, setDeletionsLoading] = useState(false);

  // Audit logs state
  const [auditLogs, setAuditLogs] = useState([]);
  const [auditActionFilter, setAuditActionFilter] = useState('');
  const [auditLoading, setAuditLoading] = useState(false);

  // Manual daily report state
  const [reportBusy, setReportBusy] = useState(false);
  const [reportResult, setReportResult] = useState(null);
  const [reportOwnerUid, setReportOwnerUid] = useState('');
  const [reportForce, setReportForce] = useState(false);

  const [localError, setLocalError] = useState('');

  const loadAccounts = useCallback(async () => {
    setAccountsLoading(true);
    setLocalError('');
    try {
      const qs = new URLSearchParams();
      if (platformFilter !== 'all') qs.set('platform', platformFilter);
      if (statusFilter !== 'all') qs.set('status', statusFilter);
      if (searchQuery.trim()) qs.set('q', searchQuery.trim());
      const query = qs.toString();
      const data = await api(`/admin/connected-accounts${query ? `?${query}` : ''}`);
      setAccounts(Array.isArray(data?.accounts) ? data.accounts : []);
      if (data?.summary) setSummary(data.summary);
    } catch (err) {
      const msg = err?.message || 'Failed to load connected accounts.';
      setLocalError(msg);
      if (setError) setError(msg);
    } finally {
      setAccountsLoading(false);
    }
  }, [platformFilter, statusFilter, searchQuery, setError]);

  const loadDeletions = useCallback(async () => {
    setDeletionsLoading(true);
    setLocalError('');
    try {
      const data = await api('/admin/data-deletion-requests');
      setDeletions(Array.isArray(data?.requests) ? data.requests : []);
    } catch (err) {
      const msg = err?.message || 'Failed to load data deletion requests.';
      setLocalError(msg);
      if (setError) setError(msg);
    } finally {
      setDeletionsLoading(false);
    }
  }, [setError]);

  const loadAuditLogs = useCallback(async () => {
    setAuditLoading(true);
    setLocalError('');
    try {
      const qs = new URLSearchParams({ limit: '50' });
      if (auditActionFilter.trim()) qs.set('action', auditActionFilter.trim());
      const data = await api(`/admin/audit-logs?${qs.toString()}`);
      setAuditLogs(Array.isArray(data?.logs) ? data.logs : []);
    } catch (err) {
      const msg = err?.message || 'Failed to load audit logs.';
      setLocalError(msg);
      if (setError) setError(msg);
    } finally {
      setAuditLoading(false);
    }
  }, [auditActionFilter, setError]);

  useEffect(() => {
    if (subtab === 'accounts') {
      loadAccounts();
    } else if (subtab === 'deletions') {
      loadDeletions();
    } else if (subtab === 'audit') {
      loadAuditLogs();
    }
  }, [subtab, loadAccounts, loadDeletions, loadAuditLogs]);

  async function handleCheckHealth(account) {
    setActionBusyId(`health:${account.channel_id}`);
    setLocalError('');
    try {
      const res = await api(`/admin/connected-accounts/${account.channel_id}/health`, {
        method: 'POST',
      });
      setHealthResults((prev) => ({ ...prev, [account.channel_id]: res }));
      if (showToast) {
        showToast(
          res.issues?.length
            ? `Health check: ${res.health_status} (${res.issues.length} issue${res.issues.length === 1 ? '' : 's'})`
            : `Health check passed for ${account.channel_name}`,
        );
      }
    } catch (err) {
      const msg = err?.message || 'Health check failed.';
      setLocalError(msg);
      if (setError) setError(msg);
    } finally {
      setActionBusyId(null);
    }
  }

  async function handleConfirmDisconnect() {
    if (!confirmDisconnect) return;
    const account = confirmDisconnect;
    setActionBusyId(`disconnect:${account.channel_id}`);
    setLocalError('');
    try {
      await api(`/admin/connected-accounts/${account.channel_id}/disconnect`, {
        method: 'POST',
      });
      setConfirmDisconnect(null);
      setHealthResults((prev) => {
        const next = { ...prev };
        delete next[account.channel_id];
        return next;
      });
      if (showToast) showToast(`Disconnected ${account.platform} account for ${account.channel_name}`);
      await loadAccounts();
    } catch (err) {
      const msg = err?.message || 'Failed to disconnect account.';
      setLocalError(msg);
      if (setError) setError(msg);
    } finally {
      setActionBusyId(null);
    }
  }

  async function handleRunReport(dryRun) {
    setReportBusy(true);
    setLocalError('');
    try {
      const payload = {
        dry_run: Boolean(dryRun),
        force: Boolean(reportForce),
      };
      if (reportOwnerUid.trim()) payload.owner_uid = reportOwnerUid.trim();
      const res = await api('/admin/reports/daily/generate', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setReportResult(res);
      if (showToast) {
        showToast(
          dryRun
            ? `Daily report preview generated for ${res?.reportDate || 'today'}`
            : `Daily report status: ${res?.status || res?.deliveryStatus || 'completed'}`,
        );
      }
    } catch (err) {
      const msg = err?.message || 'Daily report request failed.';
      setLocalError(msg);
      if (setError) setError(msg);
    } finally {
      setReportBusy(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <ShieldCheck size={20} />
            <div>
              <h2 style={{ margin: 0 }}>Admin Operations Console</h2>
              <small style={{ opacity: 0.78 }}>
                RBAC-protected overview of linked social accounts, Meta data deletions, audit logs, and daily digests. Raw OAuth tokens and secrets are never displayed.
              </small>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`subtab ${subtab === 'accounts' ? 'active' : ''}`}
              onClick={() => setSubtab('accounts')}
            >
              Connected Accounts ({summary.total})
            </button>
            <button
              type="button"
              className={`subtab ${subtab === 'deletions' ? 'active' : ''}`}
              onClick={() => setSubtab('deletions')}
            >
              Data Deletions
            </button>
            <button
              type="button"
              className={`subtab ${subtab === 'audit' ? 'active' : ''}`}
              onClick={() => setSubtab('audit')}
            >
              Audit Logs
            </button>
            <button
              type="button"
              className={`subtab ${subtab === 'reports' ? 'active' : ''}`}
              onClick={() => setSubtab('reports')}
            >
              Reports
            </button>
          </div>
        </div>

        {localError && (
          <div
            role="alert"
            style={{
              marginTop: 12,
              padding: '10px 12px',
              borderRadius: 'var(--radius-control)',
              border: '1px solid rgba(239, 68, 68, 0.35)',
              background: 'rgba(239, 68, 68, 0.08)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <span className="status-text warn">{localError}</span>
            <button
              type="button"
              className="button secondary sm"
              onClick={() => setLocalError('')}
              aria-label="Dismiss error"
            >
              <X size={14} />
            </button>
          </div>
        )}
      </div>

      {/* CONNECTED ACCOUNTS SUBTAB */}
      {subtab === 'accounts' && (
        <div className="card">
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))',
              gap: 10,
              marginBottom: 16,
            }}
          >
            {[
              { label: 'Total Linked', value: summary.total },
              { label: 'Connected', value: summary.connected },
              { label: 'Healthy', value: summary.healthy },
              { label: 'Needs Attention', value: summary.attention },
              { label: 'Disconnected', value: summary.disconnected },
              { label: 'YouTube', value: summary.youtube },
              { label: 'Instagram', value: summary.instagram },
            ].map((kpi) => (
              <div
                key={kpi.label}
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-control)',
                  border: '1px solid rgba(148, 163, 184, 0.2)',
                  background: 'rgba(148, 163, 184, 0.05)',
                }}
              >
                <div style={{ fontSize: 12, opacity: 0.72 }}>{kpi.label}</div>
                <div style={{ fontSize: 22, fontWeight: 700, marginTop: 2 }}>{kpi.value}</div>
              </div>
            ))}
          </div>

          <div className="form-grid" style={{ marginBottom: 14, alignItems: 'end' }}>
            <label>
              Search accounts
              <div style={{ position: 'relative' }}>
                <Search
                  size={14}
                  style={{
                    position: 'absolute',
                    left: 10,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    opacity: 0.6,
                    pointerEvents: 'none',
                  }}
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Channel, owner email, account ID…"
                  style={{ paddingLeft: 32 }}
                />
              </div>
            </label>
            <label>
              Platform
              <select value={platformFilter} onChange={(e) => setPlatformFilter(e.target.value)}>
                <option value="all">All Platforms</option>
                <option value="youtube">YouTube</option>
                <option value="instagram">Instagram</option>
              </select>
            </label>
            <label>
              Status
              <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                <option value="all">All Statuses</option>
                <option value="connected">Connected</option>
                <option value="attention">Needs Attention / Error</option>
                <option value="disconnected">Disconnected</option>
              </select>
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="button secondary sm"
                onClick={loadAccounts}
                disabled={accountsLoading}
              >
                <RefreshCw size={14} /> {accountsLoading ? 'Loading…' : 'Refresh'}
              </button>
            </div>
          </div>

          {accountsLoading && accounts.length === 0 ? (
            <p style={{ opacity: 0.72, padding: '16px 0' }}>Loading connected accounts…</p>
          ) : accounts.length === 0 ? (
            <p style={{ opacity: 0.72, padding: '16px 0' }}>
              No linked social accounts match the current filters.
            </p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ textAlign: 'left', borderBottom: '1px solid rgba(148, 163, 184, 0.25)' }}>
                    <th style={{ padding: '10px 8px' }}>Channel / Account</th>
                    <th style={{ padding: '10px 8px' }}>Platform</th>
                    <th style={{ padding: '10px 8px' }}>Owner / Tenant</th>
                    <th style={{ padding: '10px 8px' }}>Health</th>
                    <th style={{ padding: '10px 8px' }}>Token Expiry</th>
                    <th style={{ padding: '10px 8px' }}>Scopes</th>
                    <th style={{ padding: '10px 8px' }}>Last Error</th>
                    <th style={{ padding: '10px 8px', textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((acc) => {
                    const badge = getHealthBadge(acc.health_status);
                    const BadgeIcon = badge.icon;
                    const healthDetail = healthResults[acc.channel_id];
                    const busyHealth = actionBusyId === `health:${acc.channel_id}`;
                    const busyDisconnect = actionBusyId === `disconnect:${acc.channel_id}`;

                    return (
                      <React.Fragment key={`${acc.id}-${acc.channel_id}`}>
                        <tr style={{ borderBottom: '1px solid rgba(148, 163, 184, 0.14)', verticalAlign: 'top' }}>
                          <td style={{ padding: '10px 8px' }}>
                            <div style={{ fontWeight: 600 }}>{acc.channel_name}</div>
                            <div style={{ fontSize: 12, opacity: 0.75 }}>
                              {acc.account_label || 'Unlabeled'}
                              {acc.account_id ? ` · ID: ${acc.account_id}` : ''}
                            </div>
                          </td>
                          <td style={{ padding: '10px 8px', textTransform: 'capitalize' }}>
                            {acc.platform || '—'}
                            {acc.account_type ? (
                              <div style={{ fontSize: 11, opacity: 0.7 }}>{acc.account_type}</div>
                            ) : null}
                          </td>
                          <td style={{ padding: '10px 8px' }}>
                            <div>{acc.owner_name || acc.owner_email || acc.owner_uid || '—'}</div>
                            <div style={{ fontSize: 11, opacity: 0.72 }}>
                              {acc.owner_email ? `${acc.owner_email} · ` : ''}
                              {acc.tenant_name || acc.tenant_id || '—'}
                            </div>
                          </td>
                          <td style={{ padding: '10px 8px' }}>
                            <span
                              className={`status-text ${badge.cls}`}
                              style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                            >
                              <BadgeIcon size={13} /> {badge.label}
                            </span>
                            <div style={{ fontSize: 11, opacity: 0.7, marginTop: 2 }}>
                              {acc.has_encrypted_token ? 'Encrypted token stored' : 'No token stored'}
                            </div>
                          </td>
                          <td style={{ padding: '10px 8px', whiteSpace: 'nowrap' }}>
                            <div>{formatDateTime(acc.expires_at)}</div>
                            {acc.is_expired && (
                              <div className="status-text warn" style={{ fontSize: 11 }}>
                                Expired
                              </div>
                            )}
                            {!acc.is_expired && acc.is_expiring_soon && (
                              <div className="status-text warn" style={{ fontSize: 11 }}>
                                Expiring soon
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '10px 8px' }}>
                            <span title={(acc.granted_scopes || []).join(', ')}>
                              {(acc.granted_scopes || []).length} scope{(acc.granted_scopes || []).length === 1 ? '' : 's'}
                            </span>
                          </td>
                          <td style={{ padding: '10px 8px', maxWidth: 220, wordBreak: 'break-word' }}>
                            {acc.last_error ? (
                              <span className="status-text warn" style={{ fontSize: 12 }}>
                                {acc.last_error}
                              </span>
                            ) : (
                              <span style={{ opacity: 0.55 }}>—</span>
                            )}
                          </td>
                          <td style={{ padding: '10px 8px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                            <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                              <button
                                type="button"
                                className="button secondary sm"
                                disabled={busyHealth || busyDisconnect}
                                onClick={() => handleCheckHealth(acc)}
                              >
                                <Activity size={13} /> {busyHealth ? 'Checking…' : 'Check Health'}
                              </button>
                              <button
                                type="button"
                                className="button danger sm"
                                disabled={!acc.connected || busyHealth || busyDisconnect}
                                onClick={() => setConfirmDisconnect(acc)}
                              >
                                <Trash2 size={13} /> Disconnect
                              </button>
                            </div>
                          </td>
                        </tr>
                        {healthDetail && (
                          <tr style={{ background: 'rgba(148, 163, 184, 0.05)' }}>
                            <td colSpan={8} style={{ padding: '8px 12px', fontSize: 12 }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                                <div>
                                  <strong>Health check ({formatDateTime(healthDetail.checked_at)}):</strong>{' '}
                                  Status <code>{healthDetail.health_status}</code> · OAuth server configured:{' '}
                                  <strong>{healthDetail.oauth_server_configured ? 'Yes' : 'No'}</strong>
                                </div>
                                <button
                                  type="button"
                                  className="button secondary sm"
                                  onClick={() =>
                                    setHealthResults((prev) => {
                                      const next = { ...prev };
                                      delete next[acc.channel_id];
                                      return next;
                                    })
                                  }
                                >
                                  Dismiss
                                </button>
                              </div>
                              {healthDetail.issues?.length > 0 && (
                                <ul style={{ margin: '6px 0 0 18px', padding: 0 }}>
                                  {healthDetail.issues.map((issue, idx) => (
                                    <li key={idx} className="status-text warn">
                                      {issue}
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* DATA DELETIONS SUBTAB */}
      {subtab === 'deletions' && (
        <div className="card">
          <div className="card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h3 style={{ margin: 0 }}>Meta Data Deletion Requests</h3>
              <small style={{ opacity: 0.75 }}>
                Verified HMAC-SHA256 callbacks received at <code>/data-deletion</code>. Meta user IDs are masked.
              </small>
            </div>
            <button type="button" className="button secondary sm" onClick={loadDeletions} disabled={deletionsLoading}>
              <RefreshCw size={14} /> {deletionsLoading ? 'Loading…' : 'Refresh'}
            </button>
          </div>

          {deletionsLoading && deletions.length === 0 ? (
            <p style={{ opacity: 0.72, padding: '14px 0' }}>Loading deletion requests…</p>
          ) : deletions.length === 0 ? (
            <p style={{ opacity: 0.72, padding: '14px 0' }}>
              No Meta data deletion requests have been recorded yet.
            </p>
          ) : (
            <div style={{ overflowX: 'auto', marginTop: 12 }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ textAlign: 'left', borderBottom: '1px solid rgba(148, 163, 184, 0.25)' }}>
                    <th style={{ padding: '10px 8px' }}>Confirmation Code</th>
                    <th style={{ padding: '10px 8px' }}>Meta User (Masked)</th>
                    <th style={{ padding: '10px 8px' }}>Status</th>
                    <th style={{ padding: '10px 8px' }}>Revoked Accounts</th>
                    <th style={{ padding: '10px 8px' }}>Requested</th>
                    <th style={{ padding: '10px 8px' }}>Completed</th>
                  </tr>
                </thead>
                <tbody>
                  {deletions.map((req) => (
                    <tr key={req.id} style={{ borderBottom: '1px solid rgba(148, 163, 184, 0.14)' }}>
                      <td style={{ padding: '10px 8px' }}>
                        <code>{req.confirmation_code}</code>
                      </td>
                      <td style={{ padding: '10px 8px' }}>{req.meta_user_id_masked || '****'}</td>
                      <td style={{ padding: '10px 8px' }}>
                        <span className={`status-text ${req.status === 'completed' ? 'ok' : req.status === 'failed' ? 'warn' : 'info'}`}>
                          {req.status}
                        </span>
                      </td>
                      <td style={{ padding: '10px 8px' }}>{req.revoked_accounts_count ?? 0}</td>
                      <td style={{ padding: '10px 8px', whiteSpace: 'nowrap' }}>{formatDateTime(req.requested_at)}</td>
                      <td style={{ padding: '10px 8px', whiteSpace: 'nowrap' }}>{formatDateTime(req.completed_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* AUDIT LOGS SUBTAB */}
      {subtab === 'audit' && (
        <div className="card">
          <div className="card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h3 style={{ margin: 0 }}>Recent Admin & Security Audit Logs</h3>
              <small style={{ opacity: 0.75 }}>Latest 50 recorded events across connected accounts, deletions, and reports.</small>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                type="text"
                value={auditActionFilter}
                onChange={(e) => setAuditActionFilter(e.target.value)}
                placeholder="Filter by exact action…"
                style={{ width: 220 }}
              />
              <button type="button" className="button secondary sm" onClick={loadAuditLogs} disabled={auditLoading}>
                <RefreshCw size={14} /> {auditLoading ? 'Loading…' : 'Refresh'}
              </button>
            </div>
          </div>

          {auditLoading && auditLogs.length === 0 ? (
            <p style={{ opacity: 0.72, padding: '14px 0' }}>Loading audit logs…</p>
          ) : auditLogs.length === 0 ? (
            <p style={{ opacity: 0.72, padding: '14px 0' }}>No matching audit log entries found.</p>
          ) : (
            <div className="checklist" style={{ marginTop: 12 }}>
              {auditLogs.map((entry) => (
                <div
                  key={entry.id}
                  className="checklist-item"
                  style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}
                >
                  <div style={{ width: '100%', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <span>
                      <strong>{entry.action}</strong>{' '}
                      <span style={{ opacity: 0.7, fontSize: 12 }}>
                        ({entry.resource_type}#{entry.resource_id || '—'})
                      </span>
                    </span>
                    <span style={{ fontSize: 12, opacity: 0.72 }}>{formatDateTime(entry.created_at)}</span>
                  </div>
                  <div style={{ fontSize: 12, opacity: 0.78 }}>
                    Actor: <code>{entry.actor_uid || 'system'}</code> ({entry.actor_role || 'unknown'})
                    {entry.tenant_id ? ` · Tenant: ${entry.tenant_id}` : ''}
                  </div>
                  {entry.details_json && entry.details_json !== '{}' && (
                    <div style={{ fontSize: 12, opacity: 0.72, wordBreak: 'break-word' }}>
                      {safeParseDetails(entry.details_json)}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* REPORTS SUBTAB */}
      {subtab === 'reports' && (
        <div className="card">
          <div className="card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <FileText size={18} />
              <div>
                <h3 style={{ margin: 0 }}>Manual Daily Report Dispatch</h3>
                <small style={{ opacity: 0.75 }}>
                  Preview without writing to the database (dry run) or generate and store/send the daily digest using the user&apos;s configured timezone.
                </small>
              </div>
            </div>
          </div>

          <div className="form-grid" style={{ marginTop: 14 }}>
            <label>
              Owner UID (leave blank for your admin account)
              <input
                type="text"
                value={reportOwnerUid}
                onChange={(e) => setReportOwnerUid(e.target.value)}
                placeholder="Optional target owner UID"
              />
            </label>
            <label className="checkbox-row" style={{ alignSelf: 'end', paddingBottom: 8 }}>
              <input
                type="checkbox"
                checked={reportForce}
                onChange={(e) => setReportForce(e.target.checked)}
              />
              <span>Force regenerate even if already stored/sent today</span>
            </label>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            <button
              type="button"
              className="button secondary sm"
              disabled={reportBusy}
              onClick={() => handleRunReport(true)}
            >
              <Activity size={14} /> {reportBusy ? 'Running…' : 'Dry-Run Preview'}
            </button>
            <button
              type="button"
              className="button primary sm"
              disabled={reportBusy}
              onClick={() => handleRunReport(false)}
            >
              <FileText size={14} /> {reportBusy ? 'Running…' : 'Generate Daily Report'}
            </button>
          </div>

          {reportResult && (
            <div
              style={{
                marginTop: 16,
                padding: 12,
                borderRadius: 'var(--radius-control)',
                border: '1px solid rgba(148, 163, 184, 0.25)',
                background: 'rgba(148, 163, 184, 0.05)',
                fontSize: 13,
              }}
            >
              <div className="checklist">
                <div className="checklist-item">
                  <span>Dispatch Status</span>
                  <span className="status-text ok">{reportResult.status || reportResult.deliveryStatus || 'done'}</span>
                </div>
                <div className="checklist-item">
                  <span>Report Date / Timezone</span>
                  <span>
                    {reportResult.reportDate} · {reportResult.timezone}
                  </span>
                </div>
                <div className="checklist-item">
                  <span>Delivery Provider</span>
                  <span>{reportResult.provider || 'in_app'}</span>
                </div>
                {reportResult.digest && (
                  <>
                    <div className="checklist-item">
                      <span>Published / Drafts / Ready</span>
                      <span>
                        {reportResult.digest.publishedCount} / {reportResult.digest.draftsCount} / {reportResult.digest.readyCount}
                      </span>
                    </div>
                    <div className="checklist-item">
                      <span>Failed Jobs / Quality Blocked</span>
                      <span>
                        {reportResult.digest.failedJobsCount} / {reportResult.digest.qualityBlockedCount}
                      </span>
                    </div>
                    <div className="checklist-item">
                      <span>Workers Online</span>
                      <span>
                        {reportResult.digest.onlineWorkers} / {reportResult.digest.totalWorkers}
                      </span>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* IN-APP DISCONNECT CONFIRMATION MODAL (No window.confirm) */}
      {confirmDisconnect && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="disconnect-modal-title"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(2, 6, 23, 0.65)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            zIndex: 1000,
          }}
        >
          <div className="card" style={{ maxWidth: 460, width: '100%' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <ShieldAlert size={20} />
              <h3 id="disconnect-modal-title" style={{ margin: 0 }}>
                Disconnect {confirmDisconnect.platform} Account?
              </h3>
            </div>
            <p style={{ fontSize: 13, opacity: 0.85, lineHeight: 1.5 }}>
              This will revoke the stored OAuth token for <strong>{confirmDisconnect.channel_name}</strong>{' '}
              ({confirmDisconnect.account_label || confirmDisconnect.account_id || `Channel #${confirmDisconnect.channel_id}`})
              and mark it disconnected. This action is logged in the admin audit trail and the owner will need to reconnect to resume publishing.
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button
                type="button"
                className="button secondary sm"
                disabled={Boolean(actionBusyId)}
                onClick={() => setConfirmDisconnect(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button danger sm"
                disabled={Boolean(actionBusyId)}
                onClick={handleConfirmDisconnect}
              >
                <Trash2 size={14} />{' '}
                {actionBusyId === `disconnect:${confirmDisconnect.channel_id}` ? 'Disconnecting…' : 'Confirm Disconnect'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
