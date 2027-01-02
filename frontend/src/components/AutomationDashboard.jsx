import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Cpu,
  Eye,
  Film,
  Globe,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Wifi,
  WifiOff,
  Workflow,
  XCircle,
} from 'lucide-react';
import { api } from '../lib/api';

const STATUS_BADGE_MAP = {
  published: { cls: 'ok', label: 'Published' },
  ready: { cls: 'ok', label: 'Ready' },
  scheduled: { cls: 'info', label: 'Scheduled' },
  pending: { cls: 'info', label: 'Pending' },
  draft: { cls: 'info', label: 'Draft' },
  generating: { cls: 'info', label: 'Generating' },
  rendering: { cls: 'info', label: 'Rendering' },
  running: { cls: 'info', label: 'Running' },
  uploading: { cls: 'info', label: 'Uploading' },
  waiting_for_internet: { cls: 'warn', label: 'Waiting for Internet' },
  needs_review: { cls: 'warn', label: 'Needs Review' },
  failed: { cls: 'warn', label: 'Failed' },
  canceled: { cls: 'info', label: 'Canceled' },
};

function fmtTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function fmtUptime(seconds) {
  const s = Math.max(0, Number(seconds || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function ApiStatusChip({ label, status }) {
  const cls = status === 'available' ? 'ok' : status === 'degraded' || status === 'unavailable' ? 'warn' : 'info';
  return (
    <span className={`status-text ${cls}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      {status === 'available' ? <CheckCircle2 size={14} /> : status === 'unavailable' ? <WifiOff size={14} /> : <AlertTriangle size={14} />}
      {label}: <strong>{status || 'unknown'}</strong>
    </span>
  );
}

export default function AutomationDashboard({ showToast, setError, onNavigate }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [queueTab, setQueueTab] = useState('production');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [editingChannel, setEditingChannel] = useState(null);
  const [optInChannel, setOptInChannel] = useState(null);
  const [optInConfirmed, setOptInConfirmed] = useState(false);
  const [scheduleDraft, setScheduleDraft] = useState({
    timezone: 'Asia/Kolkata',
    publish_window_start: '09:00',
    publish_window_end: '21:00',
    schedule_timer_time: '',
    posts_per_day: 1,
    ai_model_override: '',
  });
  const [localError, setLocalError] = useState('');

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setLocalError('');
    try {
      const res = await api('/automation/dashboard');
      setData(res);
    } catch (err) {
      const msg = err?.message || 'Failed to load production dashboard.';
      setLocalError(msg);
      if (setError) setError(msg);
    } finally {
      setLoading(false);
    }
  }, [setError]);

  useEffect(() => {
    void loadDashboard();
    if (!autoRefresh) return undefined;
    const id = setInterval(() => {
      void loadDashboard();
    }, 15000);
    return () => clearInterval(id);
  }, [loadDashboard, autoRefresh]);

  const runAction = useCallback(
    async (key, fn, okMsg) => {
      setBusyAction(key);
      setLocalError('');
      try {
        const res = await fn();
        if (okMsg && showToast) showToast(okMsg);
        await loadDashboard();
        return res;
      } catch (err) {
        const msg = err?.message || 'Action failed.';
        setLocalError(msg);
        if (setError) setError(msg);
        return null;
      } finally {
        setBusyAction('');
      }
    },
    [loadDashboard, setError, showToast],
  );

  const openScheduleEditor = (ch) => {
    setOptInChannel(null);
    setOptInConfirmed(false);
    setEditingChannel(ch);
    setScheduleDraft({
      timezone: ch.timezone || 'Asia/Kolkata',
      publish_window_start: ch.publish_window_start || '09:00',
      publish_window_end: ch.publish_window_end || '21:00',
      schedule_timer_time: ch.schedule_timer_time || '',
      posts_per_day: ch.posts_per_day || 1,
      ai_model_override: ch.ai_model_override || '',
    });
  };

  const openOptInPanel = (ch) => {
    setEditingChannel(null);
    setOptInConfirmed(false);
    setOptInChannel(ch);
  };

  const filteredJobs = useMemo(() => {
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    if (queueTab === 'all') return jobs;
    if (queueTab === 'production') {
      return jobs.filter((j) => ['pending', 'generating', 'rendering', 'running', 'draft', 'ready'].includes(j.status));
    }
    if (queueTab === 'scheduled') {
      return jobs.filter((j) => ['scheduled', 'uploading'].includes(j.status));
    }
    if (queueTab === 'attention') {
      return jobs.filter((j) => ['failed', 'needs_review'].includes(j.status));
    }
    return jobs.filter((j) => j.status === queueTab);
  }, [data, queueTab]);

  const summary = data?.summary || {};
  const conn = data?.connectivity || {};
  const serverStatus = data?.server_status || {};
  const automationState = data?.automation_state || 'running';
  const reviewItems = Array.isArray(data?.review_items) ? data.review_items : [];
  const recentFailures = Array.isArray(data?.recent_failures) ? data.recent_failures : [];
  const attentionCount = (summary.needs_review_jobs ?? 0) + (summary.failed_jobs ?? 0);

  const pipelineStages = [
    {
      key: 'generating',
      label: 'Generating',
      count: summary.generating ?? summary.ai_generation_active ?? 0,
      sub: 'Active AI script drafts',
      icon: Sparkles,
      tab: 'production',
      tone: 'info',
    },
    {
      key: 'rendering',
      label: 'Rendering',
      count: (summary.rendering ?? 0) + (summary.pending_jobs ?? 0),
      sub: `${summary.rendering ?? 0} encoding · ${summary.pending_jobs ?? 0} queued`,
      icon: Film,
      tab: 'production',
      tone: 'info',
    },
    {
      key: 'review',
      label: 'Human Review',
      count: summary.pending_review ?? reviewItems.length,
      sub: `${summary.ready_media_files ?? 0} MP4 file(s) ready`,
      icon: Eye,
      tab: 'attention',
      tone: (summary.pending_review ?? 0) > 0 ? 'warn' : 'ok',
    },
    {
      key: 'scheduled',
      label: 'Scheduled Publishing',
      count: (summary.scheduled_videos ?? 0) + (summary.uploading ?? 0) + (summary.offline_publish_queue ?? 0),
      sub: `${summary.offline_publish_queue ?? 0} waiting for internet`,
      icon: Send,
      tab: 'scheduled',
      tone: (summary.offline_publish_queue ?? 0) > 0 ? 'warn' : 'info',
    },
    {
      key: 'published',
      label: 'Published',
      count: summary.published_videos ?? 0,
      sub: data?.last_successful_publication ? `Last ${fmtTime(data.last_successful_publication.published_at)}` : 'No posts yet',
      icon: CheckCircle2,
      tab: 'published',
      tone: 'ok',
    },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {localError && (
        <div className="card" style={{ borderColor: 'rgba(239, 68, 68, 0.45)', background: 'rgba(239, 68, 68, 0.08)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <span className="status-text warn">
              <AlertTriangle size={15} /> {localError}
            </span>
            <button className="button secondary sm" onClick={() => setLocalError('')}>
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Safety / Test Mode Banner */}
      <div
        className="card"
        style={{
          padding: '12px 16px',
          borderColor: data?.simulation_mode ? 'rgba(59, 130, 246, 0.45)' : 'rgba(245, 158, 11, 0.45)',
          background: data?.simulation_mode ? 'rgba(59, 130, 246, 0.08)' : 'rgba(245, 158, 11, 0.08)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <span className={`status-text ${data?.simulation_mode ? 'info' : 'warn'}`} style={{ gap: 8 }}>
            {data?.simulation_mode ? <ShieldCheck size={16} /> : <ShieldAlert size={16} />}
            <strong>{data?.simulation_mode ? 'Test Mode (Simulation ON)' : 'Human Review Safeguard Active'}</strong>
            <span className="muted" style={{ fontWeight: 400 }}>
              {data?.simulation_mode
                ? 'Live uploads are simulated — no external posts will be published.'
                : 'All channels default to Review Mode. Automatic publishing requires an explicit per-channel opt-in after validation.'}
            </span>
          </span>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
            <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
            Auto-refresh (15s)
          </label>
        </div>
      </div>

      {/* Control Strip & Live Server Status */}
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 12 }}>
          <div>
            <h2>Production &amp; Automation Dashboard</h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              Live status for AI generation, rendering, human review, scheduled publishing, and recovery queues.
            </p>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <span
              className={`status-text ${
                automationState === 'running' ? 'ok' : automationState === 'paused' ? 'info' : 'warn'
              }`}
              style={{ marginRight: 6 }}
            >
              <Activity size={15} /> Engine: <strong>{automationState.toUpperCase()}</strong>
            </span>
            <button
              className="button primary sm"
              disabled={busyAction === 'start' || automationState === 'running'}
              onClick={() => runAction('start', () => api('/automation/start', { method: 'POST' }), 'Automation started.')}
            >
              <Play size={14} /> Start
            </button>
            <button
              className="button secondary sm"
              disabled={busyAction === 'pause' || automationState !== 'running'}
              onClick={() => runAction('pause', () => api('/automation/pause', { method: 'POST' }), 'Automation paused safely.')}
            >
              <Pause size={14} /> Pause
            </button>
            <button
              className="button secondary sm"
              disabled={busyAction === 'resume' || automationState === 'running'}
              onClick={() => runAction('resume', () => api('/automation/resume', { method: 'POST' }), 'Automation resumed.')}
            >
              <RotateCcw size={14} /> Resume
            </button>
            <button
              className="button danger sm"
              disabled={busyAction === 'stop' || automationState === 'stopped'}
              onClick={() =>
                runAction('stop', () => api('/automation/stop', { method: 'POST' }), 'Automation stopped safely.')
              }
            >
              <Square size={14} /> Safe Stop
            </button>
            <button
              className="button secondary sm"
              disabled={busyAction === 'connectivity'}
              onClick={() =>
                runAction(
                  'connectivity',
                  () => api('/automation/connectivity/check', { method: 'POST' }),
                  'Connectivity & API health refreshed.',
                )
              }
            >
              <RefreshCw size={14} className={busyAction === 'connectivity' || loading ? 'spin' : ''} /> Check Network
            </button>
            <button
              className="button primary sm"
              disabled={busyAction === 'workflow'}
              onClick={() =>
                runAction(
                  'workflow',
                  () => api('/automation/daily-workflow/run', { method: 'POST', body: JSON.stringify({ include_report: true }) }),
                  'Daily workflow triggered.',
                )
              }
            >
              <Workflow size={14} /> Run Daily Workflow
            </button>
          </div>
        </div>

        {/* Live Server / Connectivity Status Strip */}
        <div className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', marginTop: 14 }}>
          <div className="checklist-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Server size={16} />
              <strong>Server &amp; Queue</strong>
            </div>
            <span className={`status-text ${serverStatus.status === 'online' ? 'ok' : 'warn'}`}>
              {serverStatus.status === 'online' ? 'Online' : 'Checking...'} · Worker: {serverStatus.worker_mode || 'embedded'}
            </span>
            <small className="muted">
              Uptime: {fmtUptime(serverStatus.uptime_seconds)} · Backend: {(serverStatus.data_backend || 'sqlite').toUpperCase()}
            </small>
            <small className="muted">Updated: {fmtTime(serverStatus.last_heartbeat_at)}</small>
          </div>

          <div className="checklist-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {conn.internet_online ? <Wifi size={16} /> : <WifiOff size={16} />}
              <strong>Internet &amp; Platform APIs</strong>
            </div>
            <span className={`status-text ${conn.internet_online ? 'ok' : 'warn'}`}>
              {conn.internet_online ? 'Online' : 'Offline — Queueing locally'}
            </span>
            <ApiStatusChip label="YouTube" status={conn.youtube_api_status} />
            <ApiStatusChip label="Instagram" status={conn.instagram_api_status} />
          </div>

          <div className="checklist-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Cpu size={16} />
              <strong>AI Engine Status</strong>
            </div>
            {data?.gemini_status && (
              <span className={`status-text ${data.gemini_status.api_key_configured && !data.gemini_status.exhausted ? 'ok' : 'warn'}`}>
                Gemini:{' '}
                {!data.gemini_status.api_key_configured
                  ? 'API Key Not Configured'
                  : data.gemini_status.exhausted
                    ? `Quota Exhausted (${data.gemini_status.used_today}/${data.gemini_status.limit})`
                    : `Ready (${data.gemini_status.used_today}/${data.gemini_status.limit} today)`}
              </span>
            )}
            <small className="muted">
              Routing: <strong>{data?.routing_mode || 'intelligent'}</strong>
              {data?.gemini_status?.free_tier_only ? ' · Free-tier guard ON' : ''}
            </small>
            {(data?.gemini_status?.legacy_ollama_enabled || conn.ollama_online) && (
              <small className={`status-text ${conn.ollama_online ? 'ok' : 'muted'}`}>
                Ollama: {conn.ollama_online ? `Online (${(conn.ollama_models || []).length} models)` : 'Offline'}
              </small>
            )}
          </div>

          <div className="checklist-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <CalendarClock size={16} />
              <strong>Publication Timeline</strong>
            </div>
            <small>
              <strong>Last Published:</strong>{' '}
              {data?.last_successful_publication
                ? `${data.last_successful_publication.channel_name || data.last_successful_publication.platform} · ${fmtTime(data.last_successful_publication.published_at)}`
                : 'None yet'}
            </small>
            <small>
              <strong>Next Scheduled:</strong>{' '}
              {data?.next_scheduled_publication
                ? `${data.next_scheduled_publication.channel_name || data.next_scheduled_publication.platform} · ${fmtTime(data.next_scheduled_publication.original_scheduled_at || data.next_scheduled_publication.scheduled_at)}`
                : 'None queued'}
            </small>
            <small className="muted">Daily workflow: {fmtTime(conn.last_daily_workflow_at)}</small>
          </div>
        </div>
      </section>

      {/* 5-Stage Production Pipeline Strip */}
      <section className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))' }}>
        {pipelineStages.map((stage) => {
          const Icon = stage.icon;
          return (
            <button
              key={stage.key}
              type="button"
              className="card"
              onClick={() => setQueueTab(stage.tab)}
              style={{
                padding: '14px 16px',
                textAlign: 'left',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                <small className="muted" style={{ fontWeight: 600 }}>
                  {stage.label}
                </small>
                <Icon size={15} />
              </div>
              <div style={{ fontSize: 24, fontWeight: 700, marginTop: 2 }}>{stage.count}</div>
              <small className={`status-text ${stage.tone === 'warn' ? 'warn' : 'muted'}`}>{stage.sub}</small>
            </button>
          );
        })}
      </section>

      {/* Actionable Failures Panel */}
      {recentFailures.length > 0 && (
        <section className="card" style={{ borderColor: 'rgba(239, 68, 68, 0.4)' }}>
          <div className="card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h2 style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <AlertTriangle size={18} /> Actionable Failures &amp; Blocked Jobs ({attentionCount})
              </h2>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                Fix the listed blocker before retrying — permanent errors are paused automatically to prevent loops.
              </p>
            </div>
            <button className="button secondary sm" onClick={() => setQueueTab('attention')}>
              View All in Queue
            </button>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--line, rgba(255,255,255,0.1))' }}>
                  <th style={{ padding: '8px 10px' }}>Job</th>
                  <th style={{ padding: '8px 10px' }}>Channel</th>
                  <th style={{ padding: '8px 10px' }}>Issue</th>
                  <th style={{ padding: '8px 10px' }}>Recommended Action</th>
                  <th style={{ padding: '8px 10px', textAlign: 'right' }}>Fix</th>
                </tr>
              </thead>
              <tbody>
                {recentFailures.slice(0, 10).map((job) => (
                  <tr key={job.id} style={{ borderBottom: '1px solid var(--line, rgba(255,255,255,0.06))' }}>
                    <td style={{ padding: '10px' }}>
                      <strong>#{job.id}</strong> · {job.job_type}
                      <div className="muted" style={{ fontSize: 11 }}>
                        {job.content_title || `Content #${job.content_id || '—'}`}
                      </div>
                    </td>
                    <td style={{ padding: '10px' }}>{job.channel_name || `Ch #${job.channel_id}`}</td>
                    <td style={{ padding: '10px', maxWidth: 260 }}>
                      <span className="status-text warn">
                        {job.last_error_code || job.status}
                      </span>
                      <div className="muted" style={{ fontSize: 11 }}>
                        {job.error || job.status_reason || job.stage}
                      </div>
                    </td>
                    <td style={{ padding: '10px', maxWidth: 280, fontSize: 12 }}>{job.recommended_action}</td>
                    <td style={{ padding: '10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        {job.action_target === 'channels' && onNavigate && (
                          <button
                            className="button primary sm"
                            onClick={() => onNavigate('Channels & Insights')}
                          >
                            Open Channels
                          </button>
                        )}
                        {job.action_target === 'studio' && onNavigate && (
                          <button
                            className="button secondary sm"
                            onClick={() => onNavigate('Video Studio & Upload')}
                          >
                            Open Studio
                          </button>
                        )}
                        <button
                          className="button secondary sm"
                          disabled={busyAction === `retry_${job.id}`}
                          onClick={() =>
                            runAction(
                              `retry_${job.id}`,
                              () => api(`/automation/jobs/${job.id}/retry`, { method: 'POST' }),
                              `Job #${job.id} requeued safely.`,
                            )
                          }
                        >
                          Retry
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Human Review Queue */}
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h2>Human Review Queue ({reviewItems.length})</h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              Human review is enabled by default. Approve drafts here after reviewing them, or open Video Studio to inspect script and visuals.
            </p>
          </div>
          {onNavigate && (
            <button className="button secondary sm" onClick={() => onNavigate('Video Studio & Upload')}>
              Open Video Studio
            </button>
          )}
        </div>
        {reviewItems.length === 0 ? (
          <p className="muted">No drafts are currently waiting for human review.</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--line, rgba(255,255,255,0.1))' }}>
                  <th style={{ padding: '8px 10px' }}>Draft</th>
                  <th style={{ padding: '8px 10px' }}>Channel</th>
                  <th style={{ padding: '8px 10px' }}>Stage</th>
                  <th style={{ padding: '8px 10px' }}>Media</th>
                  <th style={{ padding: '8px 10px' }}>Updated</th>
                  <th style={{ padding: '8px 10px', textAlign: 'right' }}>Review Actions</th>
                </tr>
              </thead>
              <tbody>
                {reviewItems.slice(0, 12).map((item) => (
                  <tr key={item.id} style={{ borderBottom: '1px solid var(--line, rgba(255,255,255,0.06))' }}>
                    <td style={{ padding: '10px', maxWidth: 280 }}>
                      <strong>#{item.id}</strong> · {item.title}
                    </td>
                    <td style={{ padding: '10px' }}>
                      {item.channel_name}
                      <div className="muted" style={{ fontSize: 11, textTransform: 'capitalize' }}>
                        {item.platform}
                      </div>
                    </td>
                    <td style={{ padding: '10px', textTransform: 'capitalize' }}>{item.status}</td>
                    <td style={{ padding: '10px' }}>
                      <span className={`status-text ${item.has_rendered_file ? 'ok' : 'warn'}`}>
                        {item.has_rendered_file ? 'MP4 Ready' : 'Needs Render'}
                      </span>
                    </td>
                    <td style={{ padding: '10px' }}>{fmtTime(item.updated_at)}</td>
                    <td style={{ padding: '10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        <button
                          className="button primary sm"
                          disabled={busyAction === `approve_${item.id}`}
                          onClick={() =>
                            runAction(
                              `approve_${item.id}`,
                              () =>
                                api(`/content/${item.id}/approve`, {
                                  method: 'POST',
                                  body: JSON.stringify({ approval_status: 'approved' }),
                                }),
                              `Draft #${item.id} approved for publishing.`,
                            )
                          }
                        >
                          Approve
                        </button>
                        <button
                          className="button secondary sm"
                          disabled={busyAction === `reject_${item.id}`}
                          onClick={() =>
                            runAction(
                              `reject_${item.id}`,
                              () =>
                                api(`/content/${item.id}/approve`, {
                                  method: 'POST',
                                  body: JSON.stringify({ approval_status: 'rejected' }),
                                }),
                              `Draft #${item.id} rejected.`,
                            )
                          }
                        >
                          Reject
                        </button>
                        {onNavigate && (
                          <button
                            className="button secondary sm"
                            onClick={() => onNavigate('Video Studio & Upload')}
                          >
                            Inspect
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Multi-Channel Automation & Publishing Policy Table */}
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Channels &amp; Publishing Policy</h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              Human review is the default on every channel. Automatic publishing requires an explicit per-channel opt-in after validation.
            </p>
          </div>
          <button className="button secondary sm" onClick={loadDashboard} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
          </button>
        </div>

        {(data?.channels || []).length === 0 ? (
          <p className="muted">No channels created yet. Add one in Channels &amp; Insights.</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--line, rgba(255,255,255,0.1))' }}>
                  <th style={{ padding: '8px 10px' }}>Channel</th>
                  <th style={{ padding: '8px 10px' }}>OAuth</th>
                  <th style={{ padding: '8px 10px' }}>Publishing Policy</th>
                  <th style={{ padding: '8px 10px' }}>Readiness</th>
                  <th style={{ padding: '8px 10px' }}>Schedule</th>
                  <th style={{ padding: '8px 10px', textAlign: 'right' }}>Controls</th>
                </tr>
              </thead>
              <tbody>
                {(data?.channels || []).map((ch) => {
                  const isFullAuto = ch.publishing_mode === 'full_auto' && !ch.approval_required;
                  const val = ch.validation || { passed_count: 0, total_count: 4, checks: [], blockers: [] };
                  return (
                    <tr key={ch.id} style={{ borderBottom: '1px solid var(--line, rgba(255,255,255,0.06))' }}>
                      <td style={{ padding: '10px' }}>
                        <strong>{ch.name}</strong>
                        <div className="muted" style={{ fontSize: 11, textTransform: 'capitalize' }}>
                          {ch.platform} · {ch.language} · {ch.posts_per_day}/day
                        </div>
                      </td>
                      <td style={{ padding: '10px' }}>
                        <span className={`status-text ${ch.account_connected ? 'ok' : 'warn'}`}>
                          {ch.account_connected ? ch.account_label || 'Connected' : 'Not Connected'}
                        </span>
                        {ch.account_last_error && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            {ch.account_last_error}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '10px' }}>
                        <span className={`status-text ${isFullAuto ? 'warn' : 'ok'}`}>
                          {isFullAuto ? 'Full Auto (Opted In)' : 'Review Mode (Default)'}
                        </span>
                        <div className="muted" style={{ fontSize: 11 }}>
                          {ch.active ? `Automation: ${ch.automation_mode}` : 'Channel disabled'}
                        </div>
                      </td>
                      <td style={{ padding: '10px' }}>
                        <span className={`status-text ${val.passed_count === val.total_count ? 'ok' : 'warn'}`}>
                          {val.passed_count}/{val.total_count} checks
                        </span>
                        <div className="muted" style={{ fontSize: 11 }}>
                          {ch.stage_counts?.pending_review ?? 0} in review · {ch.stage_counts?.published ?? 0} posted
                        </div>
                      </td>
                      <td style={{ padding: '10px' }}>
                        {ch.publish_window_start}–{ch.publish_window_end}
                        <div className="muted" style={{ fontSize: 11 }}>
                          {ch.timezone}
                          {ch.schedule_timer_time ? ` · Timer ${ch.schedule_timer_time}` : ''}
                        </div>
                      </td>
                      <td style={{ padding: '10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: 6 }}>
                          {isFullAuto ? (
                            <button
                              className="button secondary sm"
                              disabled={busyAction === `policy_${ch.id}`}
                              onClick={() =>
                                runAction(
                                  `policy_${ch.id}`,
                                  () =>
                                    api(`/channels/${ch.id}/agent-policy`, {
                                      method: 'PATCH',
                                      body: JSON.stringify({ publishing_mode: 'review' }),
                                    }),
                                  `${ch.name} switched back to Review Mode.`,
                                )
                              }
                            >
                              Switch to Review
                            </button>
                          ) : (
                            <button className="button secondary sm" onClick={() => openOptInPanel(ch)}>
                              Auto-Publish Opt-In
                            </button>
                          )}
                          <button
                            className="button secondary sm"
                            disabled={busyAction === `ch_${ch.id}`}
                            onClick={() =>
                              runAction(
                                `ch_${ch.id}`,
                                () =>
                                  api(`/automation/channels/${ch.id}/toggle`, {
                                    method: 'POST',
                                    body: JSON.stringify({ active: !ch.active }),
                                  }),
                                `${ch.name} ${ch.active ? 'disabled' : 'enabled'}.`,
                              )
                            }
                          >
                            {ch.active ? 'Disable' : 'Enable'}
                          </button>
                          <button className="button secondary sm" onClick={() => openScheduleEditor(ch)}>
                            Schedule
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Explicit Per-Channel Full Auto Validation & Opt-In Panel */}
      {optInChannel && (
        <section className="card" style={{ borderColor: 'rgba(245, 158, 11, 0.55)' }}>
          <div className="card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h3>Validate Automatic Publishing Opt-In — {optInChannel.name}</h3>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                Automatic publishing stays disabled unless you explicitly confirm below. Test Mode and existing approval controls remain available at all times.
              </p>
            </div>
            <button
              className="button secondary sm"
              onClick={() => {
                setOptInChannel(null);
                setOptInConfirmed(false);
              }}
            >
              Cancel
            </button>
          </div>
          <div className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', marginTop: 12 }}>
            {(optInChannel.validation?.checks || []).map((check) => (
              <div key={check.key} className="checklist-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
                <span className={`status-text ${check.ok ? 'ok' : 'warn'}`}>
                  {check.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                  <strong>{check.label}</strong>
                </span>
                <small className="muted">{check.detail}</small>
              </div>
            ))}
          </div>
          {!optInChannel.validation?.can_enable_full_auto && (
            <p className="status-text warn" style={{ marginTop: 12, fontSize: 12 }}>
              <AlertTriangle size={14} /> Resolve the required validation blockers above (active channel, connected OAuth, and ready AI engine) before enabling unattended publishing.
            </p>
          )}
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 14, fontSize: 13, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={optInConfirmed}
              disabled={!optInChannel.validation?.can_enable_full_auto}
              onChange={(e) => setOptInConfirmed(e.target.checked)}
            />
            I understand that opting in allows <strong>{optInChannel.name}</strong> to approve and publish validated videos automatically (unless Test Mode is enabled).
          </label>
          <div style={{ marginTop: 12, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              className="button secondary sm"
              onClick={() => {
                setOptInChannel(null);
                setOptInConfirmed(false);
              }}
            >
              Keep Review Mode
            </button>
            <button
              className="button primary sm"
              disabled={!optInChannel.validation?.can_enable_full_auto || !optInConfirmed || busyAction === 'opt_in_full_auto'}
              onClick={async () => {
                const res = await runAction(
                  'opt_in_full_auto',
                  () =>
                    api(`/channels/${optInChannel.id}/agent-policy`, {
                      method: 'PATCH',
                      body: JSON.stringify({ publishing_mode: 'full_auto', confirm_full_auto: true }),
                    }),
                  `${optInChannel.name} opted into Full Auto publishing.`,
                );
                if (res) {
                  setOptInChannel(null);
                  setOptInConfirmed(false);
                }
              }}
            >
              Confirm Full Auto Opt-In
            </button>
          </div>
        </section>
      )}

      {/* Inline Schedule Editor Drawer */}
      {editingChannel && (
        <section className="card" style={{ borderColor: 'rgba(99, 102, 241, 0.5)' }}>
          <div className="card-head">
            <h3>Edit Schedule — {editingChannel.name}</h3>
            <button className="button secondary sm" onClick={() => setEditingChannel(null)}>
              Cancel
            </button>
          </div>
          <div className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
            <label>
              <span>Timezone (IANA)</span>
              <input
                value={scheduleDraft.timezone}
                onChange={(e) => setScheduleDraft((p) => ({ ...p, timezone: e.target.value }))}
                placeholder="Asia/Kolkata"
              />
            </label>
            <label>
              <span>Window Start (HH:MM)</span>
              <input
                value={scheduleDraft.publish_window_start}
                onChange={(e) => setScheduleDraft((p) => ({ ...p, publish_window_start: e.target.value }))}
                placeholder="09:00"
              />
            </label>
            <label>
              <span>Window End (HH:MM)</span>
              <input
                value={scheduleDraft.publish_window_end}
                onChange={(e) => setScheduleDraft((p) => ({ ...p, publish_window_end: e.target.value }))}
                placeholder="21:00"
              />
            </label>
            <label>
              <span>Daily Timer (optional HH:MM)</span>
              <input
                value={scheduleDraft.schedule_timer_time}
                onChange={(e) => setScheduleDraft((p) => ({ ...p, schedule_timer_time: e.target.value }))}
                placeholder="18:30"
              />
            </label>
            <label>
              <span>Daily Target</span>
              <input
                type="number"
                min={1}
                max={20}
                value={scheduleDraft.posts_per_day}
                onChange={(e) => setScheduleDraft((p) => ({ ...p, posts_per_day: Number(e.target.value) || 1 }))}
              />
            </label>
            <label>
              <span>Ollama Model Override</span>
              <input
                value={scheduleDraft.ai_model_override}
                onChange={(e) => setScheduleDraft((p) => ({ ...p, ai_model_override: e.target.value }))}
                placeholder="qwen3:8b (blank = default)"
              />
            </label>
          </div>
          <div style={{ marginTop: 12, display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              className="button primary sm"
              disabled={busyAction === 'save_schedule'}
              onClick={async () => {
                const res = await runAction(
                  'save_schedule',
                  () =>
                    api(`/automation/channels/${editingChannel.id}/schedule`, {
                      method: 'PATCH',
                      body: JSON.stringify(scheduleDraft),
                    }),
                  `Saved schedule for ${editingChannel.name}.`,
                );
                if (res) setEditingChannel(null);
              }}
            >
              Save Schedule
            </button>
          </div>
        </section>
      )}

      {/* Persistent Job Queue */}
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <h2>Persistent Job Queue</h2>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {[
              { key: 'production', label: `AI / Render (${(summary.ai_generation_active ?? 0) + (summary.rendering_queue ?? 0) + (summary.ready_jobs ?? 0)})` },
              { key: 'scheduled', label: `Scheduled (${(summary.scheduled_videos ?? 0) + (summary.uploading ?? 0)})` },
              { key: 'waiting_for_internet', label: `Offline Queue (${summary.offline_publish_queue ?? 0})` },
              { key: 'attention', label: `Failures / Review (${attentionCount})` },
              { key: 'published', label: `Published (${summary.published_videos ?? 0})` },
              { key: 'all', label: 'All' },
            ].map((tab) => (
              <button
                key={tab.key}
                className={`subtab ${queueTab === tab.key ? 'active' : ''}`}
                onClick={() => setQueueTab(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {filteredJobs.length === 0 ? (
          <p className="muted">No jobs in this queue view.</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--line, rgba(255,255,255,0.1))' }}>
                  <th style={{ padding: '8px 10px' }}>Job</th>
                  <th style={{ padding: '8px 10px' }}>Channel</th>
                  <th style={{ padding: '8px 10px' }}>Status</th>
                  <th style={{ padding: '8px 10px' }}>Scheduled</th>
                  <th style={{ padding: '8px 10px' }}>Attempts</th>
                  <th style={{ padding: '8px 10px' }}>Details</th>
                  <th style={{ padding: '8px 10px', textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredJobs.map((job) => {
                  const badge = STATUS_BADGE_MAP[job.status] || { cls: 'info', label: job.status };
                  const canRetry = ['failed', 'needs_review', 'waiting_for_internet', 'canceled'].includes(job.status);
                  const postUrl = job.external_post_url || job.platform_url;
                  return (
                    <tr key={job.id} style={{ borderBottom: '1px solid var(--line, rgba(255,255,255,0.06))' }}>
                      <td style={{ padding: '10px' }}>
                        <strong>#{job.id}</strong> · {job.job_type}
                        <div className="muted" style={{ fontSize: 11 }}>
                          {job.content_title || `Content #${job.content_id || '—'}`}
                        </div>
                      </td>
                      <td style={{ padding: '10px' }}>
                        {job.channel_name || `Ch #${job.channel_id}`}
                        <div className="muted" style={{ fontSize: 11, textTransform: 'capitalize' }}>
                          {job.platform || '—'}
                        </div>
                      </td>
                      <td style={{ padding: '10px' }}>
                        <span className={`status-text ${badge.cls}`}>{badge.label}</span>
                        {job.is_permanent_error ? (
                          <div className="muted" style={{ fontSize: 11 }}>
                            <XCircle size={11} /> Permanent
                          </div>
                        ) : null}
                      </td>
                      <td style={{ padding: '10px' }}>
                        {fmtTime(job.original_scheduled_at || job.scheduled_at)}
                        {job.network_blocked_at && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            Offline since {fmtTime(job.network_blocked_at)}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '10px' }}>
                        {job.attempts}/{job.max_attempts}
                      </td>
                      <td style={{ padding: '10px', maxWidth: 320 }}>
                        <div style={{ fontSize: 12 }}>{job.status_reason || job.error || job.stage || '—'}</div>
                        {postUrl && (
                          <a href={postUrl} target="_blank" rel="noreferrer" style={{ fontSize: 11 }}>
                            Open Post
                          </a>
                        )}
                      </td>
                      <td style={{ padding: '10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: 6 }}>
                          {canRetry && (
                            <button
                              className="button secondary sm"
                              disabled={busyAction === `retry_${job.id}`}
                              onClick={() =>
                                runAction(
                                  `retry_${job.id}`,
                                  () => api(`/automation/jobs/${job.id}/retry`, { method: 'POST' }),
                                  `Job #${job.id} requeued safely.`,
                                )
                              }
                            >
                              Retry
                            </button>
                          )}
                          {onNavigate && (
                            <button
                              className="button secondary sm"
                              onClick={() => onNavigate('Video Studio & Upload')}
                            >
                              Review
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
