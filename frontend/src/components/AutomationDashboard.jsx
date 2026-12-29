import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUp,
  CalendarClock,
  CheckCircle2,
  Cpu,
  Film,
  Globe,
  Mic,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Trash2,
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

function ApiStatusChip({ label, status }) {
  const cls = status === 'available' ? 'ok' : status === 'degraded' ? 'warn' : status === 'unavailable' ? 'warn' : 'info';
  return (
    <span className={`status-text ${cls}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      {status === 'available' ? <CheckCircle2 size={14} /> : status === 'unavailable' ? <WifiOff size={14} /> : <AlertTriangle size={14} />}
      {label}: <strong>{status || 'unknown'}</strong>
    </span>
  );
}

function BuildPartBadges({ job }) {
  const parts = job?.build_parts || {};
  const entries = [
    { key: 'script', label: 'Script', status: parts.script?.status },
    { key: 'voiceover', label: 'Voice', status: job?.narration_status && job.narration_status !== 'pending' ? job.narration_status : parts.voiceover?.status },
    { key: 'visuals', label: 'Visuals', status: parts.visuals?.status },
    { key: 'subtitles', label: 'Captions', status: job?.has_subtitles ? 'ready' : parts.subtitles?.status },
    { key: 'thumbnail', label: 'Thumb', status: job?.has_thumbnail ? 'ready' : parts.thumbnail?.status },
    { key: 'video', label: 'Video', status: job?.video_status && job.video_status !== 'pending' ? job.video_status : (job?.has_rendered_video ? 'ready' : parts.video?.status) },
  ].filter((e) => e.status && e.status !== 'pending');

  if (entries.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
      {entries.map((e) => {
        const isOk = e.status === 'ready';
        const isFail = e.status === 'failed';
        const isOffline = e.status === 'offline_fallback';
        const color = isOk ? '#22c55e' : isFail ? '#ef4444' : isOffline ? '#f59e0b' : 'var(--muted, #94a3b8)';
        const border = isOk ? 'rgba(34,197,94,0.35)' : isFail ? 'rgba(239,68,68,0.45)' : isOffline ? 'rgba(245,158,11,0.4)' : 'rgba(148,163,184,0.25)';
        const icon = isOk ? '✓' : isFail ? '✗' : isOffline ? '⚡' : '·';
        return (
          <span
            key={e.key}
            title={`${e.label}: ${e.status}${parts[e.key]?.error ? ` — ${parts[e.key].error}` : ''}`}
            style={{
              fontSize: 10,
              padding: '1px 6px',
              borderRadius: 999,
              border: `1px solid ${border}`,
              color,
              whiteSpace: 'nowrap',
            }}
          >
            {icon} {e.label}
          </span>
        );
      })}
    </div>
  );
}

export default function AutomationDashboard({ showToast, setError, onNavigate }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [queueTab, setQueueTab] = useState('all');
  const [expandedLogJobId, setExpandedLogJobId] = useState(null);
  const [editingChannel, setEditingChannel] = useState(null);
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
      const msg = err?.message || 'Failed to load automation dashboard.';
      setLocalError(msg);
      if (setError) setError(msg);
    } finally {
      setLoading(false);
    }
  }, [setError]);

  useEffect(() => {
    void loadDashboard();
    const id = setInterval(() => {
      void loadDashboard();
    }, 30000);
    return () => clearInterval(id);
  }, [loadDashboard]);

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

  const filteredJobs = useMemo(() => {
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    if (queueTab === 'all') return jobs;
    if (queueTab === 'production') {
      return jobs.filter((j) => ['pending', 'generating', 'rendering', 'running', 'draft'].includes(j.status));
    }
    if (queueTab === 'partial') {
      return jobs.filter(
        (j) =>
          j.narration_status === 'failed' ||
          j.video_status === 'failed' ||
          j.narration_status === 'offline_fallback' ||
          j.build_parts?.voiceover?.status === 'failed' ||
          j.build_parts?.video?.status === 'failed',
      );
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
  const freeBackend = data?.free_backend_status || {};
  const automationState = data?.automation_state || 'running';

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

      {/* Control Strip */}
      <section className="card">
        <div className="card-head" style={{ flexWrap: 'wrap', gap: 12 }}>
          <div>
            <h2>Offline-First Automation Control</h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              Local Ollama generation and FFmpeg rendering continue offline. External publishing queues safely in{' '}
              <code>waiting_for_internet</code> until internet and official APIs recover.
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
                  'Connectivity & Ollama health refreshed.',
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

        {/* Connectivity Status Strip */}
        <div className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', marginTop: 14 }}>
          <div className="checklist-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {conn.internet_online ? <Wifi size={16} /> : <WifiOff size={16} />}
              <strong>Internet Reachability</strong>
            </div>
            <span className={`status-text ${conn.internet_online ? 'ok' : 'warn'}`}>
              {conn.internet_online ? 'Online' : 'Offline — Local mode active'}
            </span>
            <small className="muted">Last checked: {fmtTime(conn.last_connectivity_check_at)}</small>
          </div>

          <div className="checklist-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Globe size={16} />
              <strong>Platform API Availability</strong>
            </div>
            <ApiStatusChip label="YouTube API" status={conn.youtube_api_status} />
            <ApiStatusChip label="Instagram Graph" status={conn.instagram_api_status} />
          </div>

          <div className="checklist-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Cpu size={16} />
              <strong>AI Engine Status</strong>
            </div>
            {data?.gemini_status && (
              <span className={`status-text ${data.gemini_status.api_key_configured && !data.gemini_status.exhausted ? 'ok' : 'warn'}`}>
                Gemini Cloud:{' '}
                {!data.gemini_status.api_key_configured
                  ? 'API Key Not Configured'
                  : data.gemini_status.exhausted
                    ? `Daily Quota Exhausted (${data.gemini_status.used_today}/${data.gemini_status.limit})`
                    : data.gemini_status.enabled
                      ? `Ready (${data.gemini_status.used_today}/${data.gemini_status.limit} today)`
                      : 'Ready'}
              </span>
            )}
            <small className="muted">
              Routing: <strong>{data?.routing_mode || 'intelligent'}</strong>
              {data?.gemini_status?.default_model ? ` · Cloud: ${data.gemini_status.default_model}` : ''}
              {data?.gemini_status?.free_tier_only ? ' · Free-tier guard ON' : ''}
            </small>
            {(data?.gemini_status?.legacy_ollama_enabled || conn.ollama_online) && (
              <small className={`status-text ${conn.ollama_online ? 'ok' : 'muted'}`}>
                Legacy Ollama: {conn.ollama_online ? `Online (${(conn.ollama_models || []).length} models)` : 'Offline / Unreachable'}
                {data?.ollama_selected_model ? ` · ${data.ollama_selected_model}` : ''}
              </small>
            )}
            {Array.isArray(conn.ollama_models) && conn.ollama_models.length > 0 && (
              <small className="muted">Models: {conn.ollama_models.slice(0, 4).join(', ')}</small>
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
            <small className="muted">Simulation Mode: {data?.simulation_mode ? 'ON (no live posts)' : 'OFF'}</small>
          </div>

          <div className="checklist-item" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Mic size={16} />
              <strong>Free Backend &amp; Offline Voice</strong>
            </div>
            <small className={`status-text ${freeBackend.ffmpeg_available ? 'ok' : 'warn'}`}>
              FFmpeg: {freeBackend.ffmpeg_available ? `Ready (${freeBackend.recommended_encoder || 'libx264'})` : 'Missing'}
            </small>
            <small className={`status-text ${freeBackend.local_tts_available ? 'ok' : 'info'}`}>
              Offline TTS: {freeBackend.local_tts_available ? `Ready (${freeBackend.local_tts_engine})` : 'Not detected'}
            </small>
            <small className="muted">
              Voice Provider: <strong>{freeBackend.tts_provider || 'none'}</strong>
            </small>
          </div>
        </div>
      </section>

      {/* KPI Metrics */}
      <section className="form-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
        {[
          { label: 'Connected Channels', value: `${summary.connected_channels ?? 0} / ${summary.total_channels ?? 0}` },
          { label: 'AI Generating', value: summary.ai_generation_active ?? 0 },
          { label: 'Rendering Queue', value: summary.rendering_queue ?? 0 },
          { label: 'Retry Backoff', value: summary.pending_backoff ?? 0 },
          { label: 'Offline Queue', value: summary.offline_publish_queue ?? 0 },
          { label: 'Partial Failures', value: (summary.voiceover_failed ?? 0) + (summary.video_failed ?? 0) },
          { label: 'Published', value: summary.published_videos ?? 0 },
          { label: 'Needs Review', value: summary.needs_review_jobs ?? 0 },
          { label: 'Failed Jobs', value: summary.failed_jobs ?? 0 },
        ].map((kpi) => (
          <div key={kpi.label} className="card" style={{ padding: '14px 16px' }}>
            <small className="muted">{kpi.label}</small>
            <div style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>{kpi.value}</div>
          </div>
        ))}
      </section>

      {/* Multi-Channel Automation Table */}
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Connected Channels &amp; Automation</h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              Enable/disable individual channels, tune publish windows and timezones, or assign a local Ollama model override.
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
                  <th style={{ padding: '8px 10px' }}>Platform</th>
                  <th style={{ padding: '8px 10px' }}>OAuth</th>
                  <th style={{ padding: '8px 10px' }}>Mode</th>
                  <th style={{ padding: '8px 10px' }}>Schedule</th>
                  <th style={{ padding: '8px 10px' }}>AI Model</th>
                  <th style={{ padding: '8px 10px', textAlign: 'right' }}>Controls</th>
                </tr>
              </thead>
              <tbody>
                {(data?.channels || []).map((ch) => (
                  <tr key={ch.id} style={{ borderBottom: '1px solid var(--line, rgba(255,255,255,0.06))' }}>
                    <td style={{ padding: '10px' }}>
                      <strong>{ch.name}</strong>
                      <div className="muted" style={{ fontSize: 11 }}>
                        {ch.language} · {ch.posts_per_day}/day
                      </div>
                    </td>
                    <td style={{ padding: '10px', textTransform: 'capitalize' }}>{ch.platform}</td>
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
                    <td style={{ padding: '10px', textTransform: 'capitalize' }}>{ch.active ? ch.automation_mode : 'disabled'}</td>
                    <td style={{ padding: '10px' }}>
                      {ch.publish_window_start}–{ch.publish_window_end}
                      <div className="muted" style={{ fontSize: 11 }}>
                        {ch.timezone}
                        {ch.schedule_timer_time ? ` · Timer ${ch.schedule_timer_time}` : ''}
                      </div>
                    </td>
                    <td style={{ padding: '10px' }}>{ch.ai_model_override || 'Workspace Default'}</td>
                    <td style={{ padding: '10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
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
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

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
          <div>
            <h2>Persistent Offline &amp; Partial-Retry Queue</h2>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
              Retry only the failed part (voiceover or video build) without wasting quota or losing built parts.
            </p>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <button
              className="button secondary sm"
              disabled={busyAction === 'retry_all_failed'}
              onClick={() =>
                runAction(
                  'retry_all_failed',
                  () => api('/automation/jobs/retry-failed', { method: 'POST', body: JSON.stringify({ include_needs_review: false }) }),
                  'Queued all failed jobs for retry.',
                )
              }
            >
              <RotateCcw size={13} /> Retry All Failed
            </button>
            <button
              className="button secondary sm"
              disabled={busyAction === 'resume_offline'}
              onClick={() =>
                runAction(
                  'resume_offline',
                  () => api('/automation/jobs/retry-offline', { method: 'POST', body: JSON.stringify({ force: false }) }),
                  'Checked connectivity and resumed ready offline jobs.',
                )
              }
            >
              <Wifi size={13} /> Resume Offline Queue
            </button>
            <button
              className="button secondary sm"
              disabled={busyAction === 'clear_canceled'}
              onClick={() =>
                runAction(
                  'clear_canceled',
                  () => api('/automation/jobs/clear-finished', { method: 'POST', body: JSON.stringify({ include_ready: false }) }),
                  'Cleared canceled jobs.',
                )
              }
            >
              <Trash2 size={13} /> Clear Canceled
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
          {[
            { key: 'all', label: 'All' },
            { key: 'waiting_for_internet', label: `Offline Queue (${summary.offline_publish_queue ?? 0})` },
            { key: 'partial', label: `Part Failures (${(summary.voiceover_failed ?? 0) + (summary.video_failed ?? 0)})` },
            { key: 'production', label: `AI / Render (${(summary.ai_generation_active ?? 0) + (summary.rendering_queue ?? 0)})` },
            { key: 'scheduled', label: `Scheduled (${(summary.scheduled_videos ?? 0) + (summary.uploading ?? 0)})` },
            { key: 'attention', label: `Needs Review / Failed (${(summary.needs_review_jobs ?? 0) + (summary.failed_jobs ?? 0)})` },
            { key: 'published', label: `Published (${summary.published_videos ?? 0})` },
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
                  <th style={{ padding: '8px 10px' }}>Details &amp; Parts</th>
                  <th style={{ padding: '8px 10px', textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredJobs.map((job) => {
                  const badge = STATUS_BADGE_MAP[job.status] || { cls: 'info', label: job.status };
                  const canRetry = ['failed', 'needs_review', 'waiting_for_internet', 'canceled', 'pending'].includes(job.status);
                  const canCancel = ['pending', 'running', 'generating', 'rendering', 'uploading', 'scheduled', 'waiting_for_internet'].includes(job.status);
                  const isAwaitingWorker = job.stage === 'awaiting_local_worker';
                  const hasContent = Boolean(job.content_id);
                  const voiceFailed = job.narration_status === 'failed' || job.narration_status === 'offline_fallback' || job.build_parts?.voiceover?.status === 'failed';
                  const videoFailed = job.video_status === 'failed' || job.build_parts?.video?.status === 'failed' || (job.status === 'failed' && ['render', 'retry_video'].includes(job.job_type));
                  const postUrl = job.external_post_url || job.platform_url;
                  const hasLogs = Array.isArray(job.logs) && job.logs.length > 0;
                  return (
                    <React.Fragment key={job.id}>
                      <tr style={{ borderBottom: '1px solid var(--line, rgba(255,255,255,0.06))' }}>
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
                          {job.next_retry_at && job.status === 'pending' && (
                            <div className="muted" style={{ fontSize: 10 }}>
                              Retry: {fmtTime(job.next_retry_at)}
                            </div>
                          )}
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
                        <td style={{ padding: '10px', maxWidth: 340 }}>
                          <div style={{ fontSize: 12 }}>{job.status_reason || job.error || job.stage || '—'}</div>
                          {job.narration_status === 'failed' && job.narration_error && (
                            <div style={{ fontSize: 11, color: '#f87171', marginTop: 2 }}>
                              Voice: {job.narration_error.slice(0, 120)}
                            </div>
                          )}
                          <BuildPartBadges job={job} />
                          <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
                            {postUrl && (
                              <a href={postUrl} target="_blank" rel="noreferrer" style={{ fontSize: 11 }}>
                                Open Post
                              </a>
                            )}
                            {hasLogs && (
                              <button
                                type="button"
                                onClick={() => setExpandedLogJobId((prev) => (prev === job.id ? null : job.id))}
                                style={{ background: 'none', border: 'none', color: '#60a5fa', cursor: 'pointer', fontSize: 11, padding: 0 }}
                              >
                                {expandedLogJobId === job.id ? 'Hide Logs' : `Logs (${job.logs.length})`}
                              </button>
                            )}
                          </div>
                        </td>
                        <td style={{ padding: '10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'inline-flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                            {hasContent && voiceFailed && (
                              <button
                                className="button secondary sm"
                                title="Retry voiceover only (attaches audio to existing video without re-rendering scenes)"
                                disabled={busyAction === `rvo_${job.content_id}`}
                                onClick={() =>
                                  runAction(
                                    `rvo_${job.content_id}`,
                                    () =>
                                      api(`/content/${job.content_id}/retry-part`, {
                                        method: 'POST',
                                        body: JSON.stringify({ part: 'voiceover', allow_offline_tts: true }),
                                      }),
                                    `Queued voiceover retry for content #${job.content_id}.`,
                                  )
                                }
                              >
                                <Mic size={12} /> Voice
                              </button>
                            )}
                            {hasContent && videoFailed && (
                              <button
                                className="button secondary sm"
                                title="Retry video build (reuses saved voiceover WAV)"
                                disabled={busyAction === `rv_${job.content_id}`}
                                onClick={() =>
                                  runAction(
                                    `rv_${job.content_id}`,
                                    () =>
                                      api(`/content/${job.content_id}/retry-part`, {
                                        method: 'POST',
                                        body: JSON.stringify({ part: 'video', reuse_narration: true }),
                                      }),
                                    `Queued video build retry for content #${job.content_id}.`,
                                  )
                                }
                              >
                                <Film size={12} /> Video
                              </button>
                            )}
                            {isAwaitingWorker && (
                              <button
                                className="button secondary sm"
                                title="Switch from offline local worker to server backend"
                                disabled={busyAction === `fs_${job.id}`}
                                onClick={() =>
                                  runAction(
                                    `fs_${job.id}`,
                                    () => api(`/automation/jobs/${job.id}/force-server`, { method: 'POST' }),
                                    `Job #${job.id} switched to server backend.`,
                                  )
                                }
                              >
                                Run Here
                              </button>
                            )}
                            {canRetry && (
                              <button
                                className="button secondary sm"
                                disabled={busyAction === `retry_${job.id}`}
                                onClick={() =>
                                  runAction(
                                    `retry_${job.id}`,
                                    () => api(`/automation/jobs/${job.id}/retry`, { method: 'POST' }),
                                    `Job #${job.id} requeued safely (attempts reset).`,
                                  )
                                }
                              >
                                {job.status === 'pending' ? 'Retry Now' : 'Retry'}
                              </button>
                            )}
                            {['pending', 'waiting_for_internet'].includes(job.status) && (
                              <button
                                className="button secondary sm"
                                title="Move job to front of queue"
                                disabled={busyAction === `prio_${job.id}`}
                                onClick={() =>
                                  runAction(
                                    `prio_${job.id}`,
                                    () =>
                                      api(`/automation/jobs/${job.id}/priority`, {
                                        method: 'POST',
                                        body: JSON.stringify({ priority: 10 }),
                                      }),
                                    `Job #${job.id} prioritized.`,
                                  )
                                }
                              >
                                <ArrowUp size={12} />
                              </button>
                            )}
                            {canCancel && (
                              <button
                                className="button danger sm"
                                disabled={busyAction === `cancel_${job.id}`}
                                onClick={() =>
                                  runAction(
                                    `cancel_${job.id}`,
                                    () => api(`/jobs/${job.id}/cancel`, { method: 'POST' }),
                                    `Job #${job.id} canceled.`,
                                  )
                                }
                              >
                                Cancel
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
                      {expandedLogJobId === job.id && hasLogs && (
                        <tr style={{ background: 'rgba(15, 23, 42, 0.45)' }}>
                          <td colSpan={7} style={{ padding: '8px 14px' }}>
                            <pre style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap', maxHeight: 160, overflowY: 'auto', opacity: 0.9 }}>
                              {job.logs.join('\n')}
                            </pre>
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
      </section>
    </div>
  );
}
