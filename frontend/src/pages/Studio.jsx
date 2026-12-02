import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  Bot,
  CheckCircle2,
  Clapperboard,
  Copy,
  Download,
  FlaskConical,
  KeyRound,
  LayoutDashboard,
  LoaderCircle,
  LogOut,
  Mail,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  User,
  UserPlus,
  Video,
  XCircle,
} from 'lucide-react';
import { api, fetchAuthenticatedBlobUrl, getFreshIdToken, setSessionExpiredHandler } from '../lib/api';
import {
  auth,
  defaultStorageBucket,
  deleteChannelFromFirestore,
  deleteCurrentFirebaseAccount,
  deleteFromDefaultBucket,
  fetchWorkspaceFromFirestore,
  mapFirebaseAuthError,
  purgeUserWorkspaceFromFirestore,
  reloadFirebaseUser,
  resendVerificationEmail,
  sendPasswordReset,
  signInWithEmail,
  signInWithGoogle,
  signOutFirebase,
  signUpWithEmail,
  subscribeAuth,
  syncUserProfile,
  syncWorkspaceToFirestore,
  uploadVideoBlobToDefaultBucket,
} from '../lib/firebase';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function checkPasswordRules(pw) {
  return {
    length: pw.length >= 8,
    upper: /[A-Z]/.test(pw),
    lower: /[a-z]/.test(pw),
    number: /[0-9]/.test(pw),
  };
}

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: '' };
  }
  static getDerivedStateFromError(error) {
    return { hasError: true, message: error?.message || 'Unexpected studio error' };
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="auth-page">
          <div className="auth-card">
            <div className="error-banner">
              <AlertTriangle size={17} />
              <span>{this.state.message}</span>
            </div>
            <button
              className="button primary wide"
              onClick={() => this.setState({ hasError: false, message: '' })}
            >
              Reload workspace
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function StudioApp() {
  return (
    <ErrorBoundary>
      <StudioRoot />
    </ErrorBoundary>
  );
}

function StudioRoot() {
  const [firebaseUser, setFirebaseUser] = useState(null);
  const [verifiedMe, setVerifiedMe] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [sessionBanner, setSessionBanner] = useState('');

  async function verifySessionWithBackend() {
    if (!auth.currentUser) {
      setVerifiedMe(null);
      return;
    }
    try {
      const me = await api('/auth/me');
      setVerifiedMe(me);
      setSessionBanner('');
      if (auth.currentUser?.emailVerified) {
        await syncUserProfile(auth.currentUser).catch(() => {});
      }
    } catch (err) {
      setVerifiedMe(null);
      setSessionBanner(err.message);
    }
  }

  useEffect(() => {
    setSessionExpiredHandler((msg) => {
      setSessionBanner(msg);
      setVerifiedMe(null);
    });
    const unsub = subscribeAuth(async (user) => {
      setFirebaseUser(user);
      if (user) {
        await verifySessionWithBackend();
      } else {
        setVerifiedMe(null);
      }
      setAuthLoading(false);
    });
    return () => unsub();
  }, []);

  async function handleLogout() {
    setVerifiedMe(null);
    setSessionBanner('');
    await signOutFirebase().catch(() => {});
  }

  if (authLoading) {
    return (
      <div className="auth-page">
        <div className="loading">
          <LoaderCircle className="spin" /> Verifying Firebase session…
        </div>
      </div>
    );
  }

  if (!firebaseUser) {
    return <AuthScreen sessionBanner={sessionBanner} onSignedIn={verifySessionWithBackend} />;
  }

  return (
    <StudioWorkspace
      key={firebaseUser.uid}
      firebaseUser={firebaseUser}
      verifiedMe={verifiedMe}
      sessionBanner={sessionBanner}
      onRefreshAuth={verifySessionWithBackend}
      onLogout={handleLogout}
    />
  );
}

function AuthScreen({ sessionBanner, onSignedIn }) {
  const [mode, setMode] = useState('login'); // 'login' | 'signup' | 'reset'
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [touched, setTouched] = useState({});
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [busy, setBusy] = useState(false);

  const pwRules = checkPasswordRules(password);
  const passwordValid = pwRules.length && pwRules.upper && pwRules.lower && pwRules.number;

  const errors = {};
  if (mode === 'signup' && name.trim().length < 2) {
    errors.name = 'Display name must be at least 2 characters';
  }
  if (!EMAIL_RE.test(email.trim())) {
    errors.email = 'Enter a valid email address';
  }
  if (mode === 'login' && !password) {
    errors.password = 'Password is required';
  }
  if (mode === 'signup') {
    if (!passwordValid) errors.password = 'Password must meet all requirements below';
    if (confirmPassword !== password) errors.confirmPassword = 'Passwords do not match';
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setTouched({ name: true, email: true, password: true, confirmPassword: true });
    setError('');
    setInfo('');
    if (Object.keys(errors).length > 0) return;

    setBusy(true);
    try {
      if (mode === 'signup') {
        await signUpWithEmail(name, email, password);
        setInfo('Account created and verification email sent. Check your inbox.');
        await onSignedIn();
      } else if (mode === 'reset') {
        await sendPasswordReset(email);
        setInfo('Password reset email sent. Follow the link in your inbox, then sign in.');
      } else {
        await signInWithEmail(email, password);
        await onSignedIn();
      }
    } catch (err) {
      setError(mapFirebaseAuthError(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleGoogle() {
    setError('');
    setInfo('');
    setBusy(true);
    try {
      await signInWithGoogle();
      await onSignedIn();
    } catch (err) {
      setError(mapFirebaseAuthError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-brand">
          <div className="brand-mark text-white">
            <Sparkles size={19} />
          </div>
          <div>
            <b>
              CONTENT<span>OS</span>
            </b>
            <small>UNIVERSAL AI CONTENT STUDIO</small>
          </div>
        </div>

        <div className="auth-tabs">
          <button
            type="button"
            className={`auth-tab ${mode === 'login' ? 'active' : ''}`}
            onClick={() => {
              setMode('login');
              setError('');
              setInfo('');
              setTouched({});
            }}
          >
            Sign In
          </button>
          <button
            type="button"
            className={`auth-tab ${mode === 'signup' ? 'active' : ''}`}
            onClick={() => {
              setMode('signup');
              setError('');
              setInfo('');
              setTouched({});
            }}
          >
            Sign Up
          </button>
          <button
            type="button"
            className={`auth-tab ${mode === 'reset' ? 'active' : ''}`}
            onClick={() => {
              setMode('reset');
              setError('');
              setInfo('');
              setTouched({});
            }}
          >
            Reset Password
          </button>
        </div>

        {sessionBanner && (
          <div className="error-banner">
            <AlertTriangle size={16} />
            <span>{sessionBanner}</span>
          </div>
        )}
        {error && (
          <div className="error-banner">
            <AlertTriangle size={16} />
            <span>{error}</span>
          </div>
        )}
        {info && (
          <div className="callout" style={{ marginBottom: 12 }}>
            <CheckCircle2 size={16} />
            <span>{info}</span>
          </div>
        )}

        <form className="auth-form" onSubmit={handleSubmit} noValidate>
          {mode === 'signup' && (
            <label className="auth-field">
              Creator name
              <input
                type="text"
                value={name}
                className={touched.name && errors.name ? 'invalid' : ''}
                onBlur={() => setTouched((t) => ({ ...t, name: true }))}
                onChange={(e) => setName(e.target.value)}
                placeholder="Your studio name"
              />
              {touched.name && errors.name && <span className="field-error">{errors.name}</span>}
            </label>
          )}

          <label className="auth-field">
            Email address
            <input
              type="email"
              value={email}
              className={touched.email && errors.email ? 'invalid' : ''}
              onBlur={() => setTouched((t) => ({ ...t, email: true }))}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="creator@example.com"
            />
            {touched.email && errors.email && <span className="field-error">{errors.email}</span>}
          </label>

          {mode !== 'reset' && (
            <label className="auth-field">
              Password
              <input
                type="password"
                value={password}
                className={touched.password && errors.password ? 'invalid' : ''}
                onBlur={() => setTouched((t) => ({ ...t, password: true }))}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
              />
              {touched.password && errors.password && <span className="field-error">{errors.password}</span>}
            </label>
          )}

          {mode === 'signup' && (
            <>
              <div className="pw-rules">
                <span className={pwRules.length ? 'ok' : ''}>• 8+ characters</span>
                <span className={pwRules.upper ? 'ok' : ''}>• 1 uppercase (A-Z)</span>
                <span className={pwRules.lower ? 'ok' : ''}>• 1 lowercase (a-z)</span>
                <span className={pwRules.number ? 'ok' : ''}>• 1 number (0-9)</span>
              </div>
              <label className="auth-field">
                Confirm password
                <input
                  type="password"
                  value={confirmPassword}
                  className={touched.confirmPassword && errors.confirmPassword ? 'invalid' : ''}
                  onBlur={() => setTouched((t) => ({ ...t, confirmPassword: true }))}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter password"
                />
                {touched.confirmPassword && errors.confirmPassword && (
                  <span className="field-error">{errors.confirmPassword}</span>
                )}
              </label>
            </>
          )}

          <button className="button primary wide" disabled={busy}>
            {busy ? (
              <LoaderCircle size={15} className="spin" />
            ) : mode === 'signup' ? (
              <UserPlus size={15} />
            ) : mode === 'reset' ? (
              <Mail size={15} />
            ) : (
              <KeyRound size={15} />
            )}
            {mode === 'signup'
              ? 'Create Account'
              : mode === 'reset'
                ? 'Send Reset Link'
                : 'Sign In'}
          </button>
        </form>

        <div className="auth-divider">OR SIGN IN WITH GOOGLE</div>

        <button type="button" className="google-btn" disabled={busy} onClick={handleGoogle}>
          <ShieldCheck size={15} color="#7952fa" />
          Continue with Google (Firebase Auth)
        </button>

        <p className="auth-note">
          Firebase Authentication secures your workspace account only. YouTube and Instagram channels connect separately via OAuth inside Channel Manager.
        </p>
      </div>
    </div>
  );
}

function StudioWorkspace({ firebaseUser, verifiedMe, sessionBanner, onRefreshAuth, onLogout }) {
  const nav = [
    ['Dashboard', LayoutDashboard],
    ['Channel Manager', Radio],
    ['AI Channel Agent', Bot],
    ['Research & Review', FlaskConical],
    ['Content & Media', Clapperboard],
    ['Publishing & Queue', Send],
    ['Analytics', BarChart3],
    ['Profile', User],
    ['Settings', Settings],
  ];

  const [page, setPage] = useState('Dashboard');
  const [channels, setChannels] = useState([]);
  const [niches, setNiches] = useState([]);
  const [trends, setTrends] = useState([]);
  const [drafts, setDrafts] = useState([]);
  const [assets, setAssets] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [batches, setBatches] = useState([]);
  const [agentRuns, setAgentRuns] = useState([]);
  const [published, setPublished] = useState([]);
  const [logs, setLogs] = useState([]);
  const [dashboard, setDashboard] = useState(null);
  const [settings, setSettings] = useState({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [preselectedTrend, setPreselectedTrend] = useState(null);
  const [focusedBatchId, setFocusedBatchId] = useState('');
  const [focusedDraftId, setFocusedDraftId] = useState('');

  const cloudHydratedUidRef = useRef('');
  const syncStateRef = useRef({ knownDocs: new Map(), hashes: new Map() });
  const syncInFlightRef = useRef(false);
  const lastBgSyncAtRef = useRef(0);
  const prevActiveWorkRef = useRef(false);
  const autoStagedIdsRef = useRef(new Set());

  const emailVerified = Boolean(verifiedMe?.email_verified ?? firebaseUser?.emailVerified);

  function formatCloudErrorMessage(err) {
    const raw = err?.message || String(err || 'Cloud sync failed');
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.error === 'string') return `Cloud sync error: ${parsed.error}`;
    } catch {
      // plain string
    }
    return raw;
  }

  async function syncWorkspaceNow() {
    const uid = firebaseUser?.uid;
    if (
      !uid ||
      !auth.currentUser?.emailVerified ||
      cloudHydratedUidRef.current !== uid ||
      syncInFlightRef.current
    ) {
      return;
    }
    syncInFlightRef.current = true;
    try {
      const exported = await api('/workspace/export');
      await syncWorkspaceToFirestore(uid, exported, syncStateRef.current);
      lastBgSyncAtRef.current = Date.now();
    } catch (e) {
      setError((prev) => prev || formatCloudErrorMessage(e));
    } finally {
      syncInFlightRef.current = false;
    }
  }

  async function backgroundStageReadyDrafts(currentDrafts) {
    const uid = firebaseUser?.uid;
    if (!uid || !auth.currentUser?.emailVerified || !defaultStorageBucket) return;
    for (const d of currentDrafts) {
      if (d.status !== 'ready' || !d.rendered_url || d.staged_video_url || autoStagedIdsRef.current.has(d.id)) {
        continue;
      }
      autoStagedIdsRef.current.add(d.id);
      try {
        const token = await getFreshIdToken(false);
        const resp = await fetch(d.rendered_url, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!resp.ok) continue;
        const blob = await resp.blob();
        const { objectPath, downloadUrl } = await uploadVideoBlobToDefaultBucket(uid, d.channel_id, d.id, blob);
        await api(`/content/${d.id}/stage`, {
          method: 'POST',
          body: JSON.stringify({ staged_video_url: downloadUrl, staged_storage_path: objectPath }),
        });
        await syncWorkspaceNow();
      } catch {
        // Storage bucket staging is best-effort in background; user can still click Stage manually
      }
    }
  }

  async function load() {
    try {
      const [d, c, n, t, p, a, j, b, runs, pub, l, s] = await Promise.all([
        api('/dashboard'),
        api('/channels'),
        api('/niches'),
        api('/trends'),
        api('/content'),
        api('/assets'),
        api('/jobs'),
        api('/batches'),
        api('/agent/runs'),
        api('/published'),
        api('/logs'),
        api(`/settings?origin=${encodeURIComponent(window.location.origin)}`),
      ]);
      setDashboard(d);
      setChannels(c);
      setNiches(n);
      setTrends(t);
      setDrafts(p);
      setAssets(a);
      setJobs(j);
      setBatches(b);
      setAgentRuns(runs);
      setPublished(pub);
      setLogs(l);
      setSettings(s);
      setError('');

      if (cloudHydratedUidRef.current === firebaseUser?.uid && emailVerified) {
        void backgroundStageReadyDrafts(p);
        const activeNow =
          j.some((job) => job.status === 'pending' || job.status === 'running') ||
          runs.some((run) => run.status === 'running') ||
          b.some(
            (batch) =>
              batch.current_phase === 'generating_scripts' ||
              batch.current_phase === 'rendering_videos' ||
              batch.items?.some((it) => it.job_status === 'running' || it.job_status === 'pending'),
          );
        const finishedWork = prevActiveWorkRef.current && !activeNow;
        prevActiveWorkRef.current = activeNow;
        if (finishedWork || (!activeNow && Date.now() - lastBgSyncAtRef.current > 12000)) {
          void syncWorkspaceNow();
        }
      }
    } catch (e) {
      setError(e.message);
    }
  }

  const hasActiveWork = useMemo(
    () =>
      jobs.some((j) => j.status === 'pending' || j.status === 'running') ||
      agentRuns.some((r) => r.status === 'running') ||
      batches.some(
        (b) =>
          b.current_phase === 'generating_scripts' ||
          b.current_phase === 'rendering_videos' ||
          b.items?.some((it) => it.job_status === 'running' || it.job_status === 'pending'),
      ),
    [jobs, batches, agentRuns],
  );

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    const uid = firebaseUser?.uid;
    if (!uid || !emailVerified || !auth.currentUser?.emailVerified) return;
    if (cloudHydratedUidRef.current === uid) return;

    let cancelled = false;
    (async () => {
      try {
        const cloud = await fetchWorkspaceFromFirestore(uid);
        if (cancelled) return;
        syncStateRef.current = { knownDocs: cloud.knownDocs, hashes: new Map() };

        const restored = await api('/workspace/restore', {
          method: 'POST',
          body: JSON.stringify({
            settings: cloud.settings,
            channels: cloud.channels,
            trends: cloud.trends,
            drafts: cloud.drafts,
            published: cloud.published,
          }),
        });
        if (cancelled) return;

        cloudHydratedUidRef.current = uid;
        lastBgSyncAtRef.current = Date.now();
        await load();
        if (cancelled) return;
        if (
          restored?.restored_channels > 0 ||
          restored?.restored_drafts > 0 ||
          restored?.restored_trends > 0 ||
          restored?.restored_published > 0 ||
          restored?.settings_restored
        ) {
          setNotice(
            `Restored saved workspace from Cloud Firestore (${restored.restored_channels} channel(s), ${restored.restored_drafts} draft(s), ${restored.restored_trends} source(s)).`,
          );
          setTimeout(() => setNotice(''), 5000);
        }
        await syncWorkspaceNow();
      } catch (e) {
        if (!cancelled) {
          setError(formatCloudErrorMessage(e));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [firebaseUser?.uid, emailVerified]);

  useEffect(() => {
    const timer = setInterval(load, hasActiveWork ? 1200 : 15000);
    return () => clearInterval(timer);
  }, [hasActiveWork]);

  function navigateToBatchQueue(batchId) {
    if (batchId) setFocusedBatchId(batchId);
    setPage('Publishing & Queue');
    try {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch {
      // ignore
    }
  }

  function navigateToPublishDraft(draftId) {
    if (draftId) setFocusedDraftId(String(draftId));
    setPage('Publishing & Queue');
  }

  async function downloadSrtFile(subtitleUrl, contentId) {
    try {
      const token = await getFreshIdToken(false);
      const resp = await fetch(`${subtitleUrl}${subtitleUrl.includes('?') ? '&' : '?'}download=1`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!resp.ok) throw new Error('Could not download .srt subtitles.');
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `content-${contentId}.srt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(e.message);
    }
  }

  async function act(fn, message) {
    setBusy(true);
    setError('');
    try {
      const result = await fn();
      if (message) {
        setNotice(message);
        setTimeout(() => setNotice(''), 3500);
      }
      await load();
      void syncWorkspaceNow();
      return result;
    } catch (e) {
      setError(e.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const avatarLetter = (firebaseUser?.displayName || firebaseUser?.email || 'U').charAt(0).toUpperCase();

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark text-white">
            <Sparkles size={19} />
          </div>
          <div>
            <b>
              CONTENT<span>OS</span>
            </b>
            <small>CREATOR STUDIO</small>
          </div>
        </div>
        <div className="workspace">
          <div className="workspace-icon">{avatarLetter}</div>
          <div>
            <b>{firebaseUser.displayName || 'Creator Workspace'}</b>
            <small>{channels.length} isolated channel(s)</small>
          </div>
        </div>
        <div className="nav-label">WORKSPACE</div>
        <nav>
          {nav.map(([label, Icon]) => (
            <button
              key={label}
              className={`nav-item ${page === label ? 'selected' : ''}`}
              onClick={() => setPage(label)}
            >
              <Icon size={17} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="plan-card">
            <div className="plan-line">
              <span className={`live-dot ${settings.simulation_mode ? '' : 'offline'}`} /> SAFETY STATE
            </div>
            <p>
              Simulation: <b>{settings.simulation_mode ? 'ON' : 'OFF'}</b> · Automation:{' '}
              <b>{settings.automation_enabled ? 'ON' : 'OFF'}</b>
            </p>
          </div>
          <div className="profile">
            <div className="avatar">{avatarLetter}</div>
            <div>
              <b>{firebaseUser.email}</b>
              <small>
                <span className={`role-tag ${emailVerified ? 'verified' : 'unverified'}`}>
                  {emailVerified ? 'Verified' : 'Unverified'}
                </span>
              </small>
            </div>
            <button className="logout-btn" onClick={onLogout} title="Sign out">
              <LogOut size={12} /> Exit
            </button>
          </div>
        </div>
      </aside>
      <main className="main">
        <header className="topbar">
          <div className="crumb">
            <span>Workspace</span>
            <b>/</b>
            <strong>{page}</strong>
          </div>
          <div className="top-actions">
            <div className="health">
              <span className={`live-dot ${error ? 'offline' : ''}`} />
              {error ? 'Attention needed' : dashboard ? 'Isolated SQLite + Firebase Auth' : 'Connecting…'}
            </div>
            <div className="top-avatar">{avatarLetter}</div>
          </div>
        </header>
        <div className="page-content">
          {!emailVerified && (
            <div className="callout" style={{ marginBottom: 14, justifyContent: 'space-between', alignItems: 'center' }}>
              <span>
                Your email address ({firebaseUser.email}) is not yet verified. Verify it to unlock full security workflows.
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  className="button secondary"
                  onClick={() =>
                    act(async () => {
                      await resendVerificationEmail();
                    }, 'Verification email resent')
                  }
                >
                  Resend email
                </button>
                <button
                  className="button primary"
                  onClick={async () => {
                    await reloadFirebaseUser();
                    await onRefreshAuth();
                    await load();
                  }}
                >
                  I verified — refresh
                </button>
              </div>
            </div>
          )}

          <div className="page-heading">
            <div>
              <div className="eyebrow">
                <span className="eyebrow-line" /> OWNER-ISOLATED STUDIO
              </div>
              <h1>{page === 'Dashboard' ? 'Creator pipeline overview' : page}</h1>
              <p>Every channel, source, draft, video, and OAuth token is scoped strictly to your Firebase UID.</p>
            </div>
            <button className="button secondary" onClick={() => act(load, 'Workspace refreshed')}>
              <RefreshCw size={15} /> Refresh
            </button>
          </div>

          {sessionBanner && (
            <div className="error-banner">
              <AlertTriangle size={17} />
              <span>{sessionBanner}</span>
            </div>
          )}
          {error && (
            <div className="error-banner">
              <AlertTriangle size={17} />
              <span>{error}</span>
            </div>
          )}
          {notice && <div className="toast">{notice}</div>}

          {page === 'Dashboard' && (
            <Dashboard
              data={dashboard}
              channels={channels}
              trends={trends}
              jobs={jobs}
              onNavigate={setPage}
            />
          )}
          {page === 'Channel Manager' && (
            <ChannelManager
              channels={channels}
              niches={niches}
              settings={settings}
              act={act}
              busy={busy}
              setError={setError}
              setNotice={setNotice}
              load={load}
              syncStateRef={syncStateRef}
            />
          )}
          {page === 'AI Channel Agent' && (
            <AiChannelAgentManager
              channels={channels}
              agentRuns={agentRuns}
              settings={settings}
              act={act}
              busy={busy}
              onNavigatePage={setPage}
            />
          )}
          {page === 'Research & Review' && (
            <TrendManager
              trends={trends}
              niches={niches}
              channels={channels}
              act={act}
              busy={busy}
              setNotice={setNotice}
              onDraftFromTrend={(trendInfo) => {
                setPreselectedTrend(trendInfo);
                setPage('Content & Media');
              }}
              onBatchQueued={(batchId) => navigateToBatchQueue(batchId)}
            />
          )}
          {page === 'Content & Media' && (
            <ContentAndMediaManager
              channels={channels}
              trends={trends}
              drafts={drafts}
              assets={assets}
              settings={settings}
              firebaseUser={firebaseUser}
              preselectedTrend={preselectedTrend}
              onClearPreselectedTrend={() => setPreselectedTrend(null)}
              onNavigateToQueue={(batchId) => navigateToBatchQueue(batchId)}
              onOpenPublishForDraft={(draftId) => navigateToPublishDraft(draftId)}
              onDownloadSrt={downloadSrtFile}
              act={act}
              busy={busy}
              setError={setError}
              setNotice={setNotice}
            />
          )}
          {page === 'Publishing & Queue' && (
            <PublishingAndQueue
              channels={channels}
              drafts={drafts}
              jobs={jobs}
              batches={batches}
              focusedBatchId={focusedBatchId}
              focusedDraftId={focusedDraftId}
              onClearFocusedDraft={() => setFocusedDraftId('')}
              onNavigatePage={setPage}
              published={published}
              logs={logs}
              dashboard={dashboard}
              settings={settings}
              firebaseUser={firebaseUser}
              onDownloadSrt={downloadSrtFile}
              act={act}
              busy={busy}
            />
          )}
          {page === 'Analytics' && <AnalyticsPage channels={channels} />}
          {page === 'Profile' && (
            <ProfilePage
              firebaseUser={firebaseUser}
              verifiedMe={verifiedMe}
              onRefreshAuth={onRefreshAuth}
              onLogout={onLogout}
              act={act}
              syncStateRef={syncStateRef}
            />
          )}
          {page === 'Settings' && <SettingsPage settings={settings} act={act} busy={busy} />}

          <footer>
            <span>
              UNIVERSAL AI CONTENT STUDIO <b>·</b> SQLITE + FIREBASE AUTH
            </span>
            <span>
              Simulation {settings.simulation_mode ? 'enabled' : 'disabled'} · Automation{' '}
              {settings.automation_enabled ? 'enabled' : 'off'} <i className="live-dot" />
            </span>
          </footer>
        </div>
      </main>
    </div>
  );
}

function Dashboard({ data, channels, trends, jobs, onNavigate }) {
  const metrics = [
    ['Channel profiles', data?.total_channels ?? 0, Radio],
    ['Connected OAuth', data?.connected_channels ?? 0, ShieldCheck],
    ['Approved drafts', data?.approved_drafts ?? 0, CheckCircle2],
    ['Published today', data?.published_today ?? 0, ArrowUpRight],
  ];
  return (
    <>
      <div className="hero-strip">
        <div className="hero-copy">
          <div className="hero-icon">
            <Sparkles size={20} />
          </div>
          <div>
            <div className="hero-title">
              Simulation-first publishing workspace <span className="hero-pill">SAFE BY DEFAULT</span>
            </div>
            <p>
              Pending review drafts: <b>{data?.pending_review_drafts ?? 0}</b> · Queued/running jobs:{' '}
              <b>{data?.pending_jobs ?? 0}</b> · Failed jobs: <b>{data?.failed_jobs ?? 0}</b>
            </p>
          </div>
        </div>
        <button className="button white" onClick={() => onNavigate('Content & Media')}>
          <Plus size={16} /> New draft
        </button>
      </div>
      <div className="stats-grid">
        {metrics.map(([name, value, Icon]) => (
          <div className="stat-card" key={name}>
            <div className="stat-top">
              <span>{name}</span>
              <div className="stat-icon purple">
                <Icon size={16} />
              </div>
            </div>
            <div className="stat-value">{value}</div>
            <div className="stat-sub">
              <span className="muted-dot" /> Confirmed local/API state only
            </div>
          </div>
        ))}
      </div>
      <div className="dashboard-grid">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Your channels</h2>
              <p>Separate YouTube & Instagram profiles</p>
            </div>
            <button className="text-button" onClick={() => onNavigate('Channel Manager')}>
              Manage <ArrowUpRight size={14} />
            </button>
          </div>
          {channels.length ? (
            <div className="channel-list">
              {channels.map((c) => (
                <div className="channel-row" key={c.id}>
                  <div className={`channel-logo ${c.platform}`}>{c.platform === 'youtube' ? '▶' : '◎'}</div>
                  <div className="channel-info">
                    <b>{c.name}</b>
                    <small>
                      {c.platform} · {c.connected ? `OAuth: ${c.account_label}` : 'OAuth not connected'}
                    </small>
                  </div>
                  <span className={`badge ${c.connected ? 'active' : 'paused'}`}>
                    {c.connected ? 'Connected' : 'Disconnected'}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <Empty
              icon={Radio}
              title="No channel profiles"
              body="Create separate YouTube and Instagram channel profiles."
              action={() => onNavigate('Channel Manager')}
            />
          )}
        </section>
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Recent source discoveries</h2>
              <p>Source-linked RSS items</p>
            </div>
            <button className="text-button" onClick={() => onNavigate('Research & Review')}>
              Review <ArrowUpRight size={14} />
            </button>
          </div>
          {trends.length ? (
            trends.slice(0, 5).map((t) => (
              <div className="trend-row" key={t.id}>
                <span className="trend-rank">•</span>
                <div>
                  <b>{t.source_title || t.topic}</b>
                  <small>
                    {t.publisher} · {t.verified ? 'Verified' : 'Unverified'} · {t.review_status}
                  </small>
                </div>
              </div>
            ))
          ) : (
            <Empty
              icon={FlaskConical}
              title="No sources discovered"
              body="Fetch an RSS/Atom feed in Research & Review."
              action={() => onNavigate('Research & Review')}
            />
          )}
        </section>
      </div>
      <section className="panel queue-panel">
        <div className="panel-header">
          <div>
            <h2>Persistent job history</h2>
            <p>Survives restarts with recovery & retry</p>
          </div>
          <button className="text-button" onClick={() => onNavigate('Publishing & Queue')}>
            Open Queue <ArrowUpRight size={14} />
          </button>
        </div>
        {jobs.length ? (
          jobs.slice(0, 5).map((j) => (
            <div className="job-row" key={j.id}>
              <div className={`job-icon ${j.status}`}>
                <Activity size={14} />
              </div>
              <div className="job-info">
                <b>
                  Job #{j.id} · {j.job_type}
                </b>
                <small>
                  {j.stage} · {j.progress}% · {new Date(j.created_at).toLocaleString()}
                  {j.error ? ` · ${j.error}` : ''}
                </small>
              </div>
              <span className={`job-status ${j.status}`}>{j.status}</span>
            </div>
          ))
        ) : (
          <p className="muted">No render or publish jobs queued yet.</p>
        )}
      </section>
    </>
  );
}

function Empty({ icon: Icon, title, body, action }) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon size={19} />
      </div>
      <b>{title}</b>
      <p>{body}</p>
      {action && (
        <button className="text-button" onClick={action}>
          Open module <ArrowUpRight size={14} />
        </button>
      )}
    </div>
  );
}

function ChannelManager({ channels, niches, settings, act, busy, setError, setNotice, load, syncStateRef }) {
  const [name, setName] = useState('');
  const [platform, setPlatform] = useState('youtube');
  const [niche, setNiche] = useState('');
  const [language, setLanguage] = useState('English');
  const [contentKind, setContentKind] = useState('Educational Explainer');
  const [contentBrief, setContentBrief] = useState('');
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [windowStart, setWindowStart] = useState('09:00');
  const [windowEnd, setWindowEnd] = useState('21:00');
  const [postsPerDay, setPostsPerDay] = useState(1);

  useEffect(() => {
    if (niches.length && !niche) {
      setNiche(String(niches.find((n) => n.name === 'Technology')?.id || niches[0].id));
    }
  }, [niches, niche]);

  useEffect(() => {
    const onMessage = (event) => {
      if (
        !event.origin.endsWith('.run.app') &&
        !event.origin.endsWith('.ai.studio') &&
        !event.origin.includes('localhost') &&
        !event.origin.includes('127.0.0.1')
      ) {
        return;
      }
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        setNotice(event.data.message || 'OAuth account connected');
        load();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        setError(event.data.message || 'OAuth authorization failed');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  async function submit(e) {
    e.preventDefault();
    await act(
      () =>
        api('/channels', {
          method: 'POST',
          body: JSON.stringify({
            name,
            platform,
            niche_id: Number(niche),
            language,
            content_kind: contentKind,
            content_brief: contentBrief,
            timezone,
            publish_window_start: windowStart,
            publish_window_end: windowEnd,
            posts_per_day: Number(postsPerDay),
          }),
        }),
      'Channel profile added',
    );
    setName('');
    setContentBrief('');
  }

  async function startOAuthPopup(channel) {
    setError('');
    try {
      const origin = encodeURIComponent(window.location.origin);
      const data = await api(`/oauth/${channel.platform}/start?channel_id=${channel.id}&origin=${origin}`);
      const popup = window.open(data.auth_url, `${channel.platform}_oauth`, 'width=600,height=720');
      if (!popup) {
        setError('Browser blocked the OAuth popup window. Allow popups for this site and try again.');
      }
    } catch (err) {
      setError(err.message);
    }
  }

  function copyUri(uri, label) {
    if (!uri) return;
    navigator.clipboard?.writeText(uri).then(
      () => {
        setNotice(`${label} copied to clipboard`);
        setTimeout(() => setNotice(''), 2500);
      },
      () => setError(`Copy manually: ${uri}`),
    );
  }

  const youtubeRedirectUri = settings.youtube_redirect_uri || `${window.location.origin}/api/oauth/youtube/callback`;
  const metaRedirectUri = settings.meta_redirect_uri || `${window.location.origin}/api/oauth/instagram/callback`;

  return (
    <>
      <div className="callout" style={{ marginBottom: 14 }}>
        <AlertTriangle size={16} />
        <span>
          OAuth only — never enter YouTube or Instagram passwords. Instagram Reel publishing requires an eligible{' '}
          <b>Professional (Creator or Business)</b> Instagram account and approved Meta permissions (
          <code>instagram_business_basic</code>, <code>instagram_business_content_publishing</code>).
        </span>
      </div>

      {settings.legacy_redirect_uri_ignored && (
        <div className="error-banner" style={{ marginBottom: 14 }}>
          <AlertTriangle size={16} />
          <span>
            Ignored a legacy port <code>:8000</code> redirect URI in your environment configuration and switched to your active origin below. Remove any old <code>:8000</code> value from <code>GOOGLE_REDIRECT_URI</code> / <code>META_REDIRECT_URI</code> in Secrets or <code>.env</code>.
          </span>
        </div>
      )}

      <div className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-header">
          <div>
            <h2>Authorized OAuth Redirect URIs (Register Exact Match)</h2>
            <p>Add these exact callback URLs in Google Cloud Console and Meta Developer Console to prevent Error 400 redirect_uri_mismatch.</p>
          </div>
        </div>
        <div className="checklist" style={{ marginTop: 10 }}>
          <div className="checklist-item" style={{ gap: 10, flexWrap: 'wrap' }}>
            <span>
              <b>YouTube Callback:</b> <code>{youtubeRedirectUri}</code>
            </span>
            <button type="button" className="button secondary" onClick={() => copyUri(youtubeRedirectUri, 'YouTube redirect URI')}>
              <Copy size={13} /> Copy URI
            </button>
          </div>
          <div className="checklist-item" style={{ gap: 10, flexWrap: 'wrap' }}>
            <span>
              <b>Instagram Callback:</b> <code>{metaRedirectUri}</code>
            </span>
            <button type="button" className="button secondary" onClick={() => copyUri(metaRedirectUri, 'Instagram redirect URI')}>
              <Copy size={13} /> Copy URI
            </button>
          </div>
        </div>
      </div>

      <form className="panel form-panel" onSubmit={submit}>
        <div className="form-title">
          <div>
            <h2>Add a channel profile</h2>
            <p>Each profile isolates niche, language, timezone window, and OAuth credentials.</p>
          </div>
        </div>
        <div className="form-grid">
          <label>
            Channel name
            <input value={name} onChange={(e) => setName(e.target.value)} required placeholder="e.g. Everyday Tech Shorts" />
          </label>
          <label>
            Platform
            <select value={platform} onChange={(e) => setPlatform(e.target.value)}>
              <option value="youtube">YouTube</option>
              <option value="instagram">Instagram Professional</option>
            </select>
          </label>
          <label>
            Niche
            <select value={niche} onChange={(e) => setNiche(e.target.value)}>
              {niches.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                  {n.sensitivity === 'high' ? ' · stronger review' : ''}
                </option>
              ))}
            </select>
          </label>
          <label>
            Language
            <select value={language} onChange={(e) => setLanguage(e.target.value)}>
              {['English', 'Hindi', 'Hinglish', 'Spanish'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label>
            Content kind (format)
            <select value={contentKind} onChange={(e) => setContentKind(e.target.value)}>
              {[
                'Educational Explainer',
                'News Breakdown',
                'Top Tips / Listicle',
                'Myth vs Fact',
                'Storytelling',
                'Tutorial / How-To',
                'Product & Tool Spotlight',
              ].map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <label>
            Content focus / brief
            <input
              value={contentBrief}
              onChange={(e) => setContentBrief(e.target.value)}
              placeholder="e.g. Daily AI tools for solo creators"
            />
          </label>
          <label>
            Timezone
            <input value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="Asia/Kolkata" />
          </label>
          <label>
            Publishing window & daily limit
            <div style={{ display: 'flex', gap: 6 }}>
              <input type="time" value={windowStart} onChange={(e) => setWindowStart(e.target.value)} />
              <input type="time" value={windowEnd} onChange={(e) => setWindowEnd(e.target.value)} />
              <input type="number" min={1} max={20} value={postsPerDay} onChange={(e) => setPostsPerDay(e.target.value)} style={{ width: 65 }} />
            </div>
          </label>
        </div>
        <div className="form-bottom">
          <span>
            Google OAuth: {settings.google_oauth_configured ? 'Configured' : 'Missing client creds'} · Meta OAuth:{' '}
            {settings.meta_oauth_configured ? 'Configured' : 'Missing app creds'}
          </span>
          <button className="button primary" disabled={busy || !name || !niche}>
            <Plus size={15} /> Add profile
          </button>
        </div>
      </form>

      <div className="channels-grid">
        {channels.map((c) => {
          const oauthConfigured =
            c.platform === 'youtube' ? settings.google_oauth_configured : settings.meta_oauth_configured;
          return (
            <article className="channel-card" key={c.id}>
              <div className="channel-card-top">
                <div className={`channel-logo large ${c.platform}`}>{c.platform === 'youtube' ? '▶' : '◎'}</div>
                <span className={`badge ${c.connected ? 'active' : 'paused'}`}>
                  {c.connected ? `Connected · ${c.account_label || c.account_id}` : 'Not connected'}
                </span>
              </div>
              <div className="channel-card-name">
                <h3>{c.name}</h3>
              </div>
              <div className="channel-platform">
                {c.platform} · {niches.find((n) => n.id === c.niche_id)?.name || 'Custom'} · {c.language}
              </div>

              <div className="meta-chips">
                {c.content_kind && <span className="meta-chip">{c.content_kind}</span>}
                {c.account_type && <span className="meta-chip">{c.account_type}</span>}
                {c.last_refreshed_at && (
                  <span className="meta-chip">Refreshed {new Date(c.last_refreshed_at).toLocaleDateString()}</span>
                )}
                {c.granted_scopes && <span className="meta-chip ok">Scopes granted</span>}
                {!oauthConfigured && <span className="meta-chip warn">Server OAuth creds missing</span>}
              </div>

              {c.last_error && (
                <div className="error-banner" style={{ marginTop: 8 }}>
                  <AlertTriangle size={14} />
                  <span>{c.last_error}</span>
                </div>
              )}

              <div className="channel-divider" />
              <div className="channel-kpis">
                <div>
                  <small>WINDOW</small>
                  <b>
                    {c.publish_window_start}–{c.publish_window_end}
                  </b>
                </div>
                <div>
                  <small>QUOTA</small>
                  <b>{c.posts_per_day}/day</b>
                </div>
                <div>
                  <small>TIMEZONE</small>
                  <b>{c.timezone}</b>
                </div>
              </div>

              <div className="draft-actions" style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="button primary"
                  disabled={busy || !oauthConfigured}
                  onClick={() => startOAuthPopup(c)}
                  title={!oauthConfigured ? 'Configure OAuth credentials in server environment first' : ''}
                >
                  {c.connected ? 'Reconnect OAuth' : 'Connect via OAuth'}
                </button>
                {c.connected && (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy}
                    onClick={() => act(() => api(`/oauth/${c.id}/disconnect`, { method: 'POST' }), `${c.name} disconnected`)}
                  >
                    Disconnect
                  </button>
                )}
                <button
                  type="button"
                  className="delete-link"
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      const res = await api(`/channels/${c.id}`, { method: 'DELETE' });
                      if (res?.cloud_id) {
                        await deleteChannelFromFirestore(res.cloud_id, res.cascade_cloud_ids, syncStateRef?.current);
                      }
                      return res;
                    }, 'Channel deleted')
                  }
                >
                  Delete
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}

function TrendManager({ trends, niches, channels, act, busy, setNotice, onDraftFromTrend, onBatchQueued }) {
  const [niche, setNiche] = useState('');
  const [topicQuery, setTopicQuery] = useState('');
  const [feedUrl, setFeedUrl] = useState('');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [selectedIds, setSelectedIds] = useState([]);
  const [showBatchForm, setShowBatchForm] = useState(false);

  // Relevant production questions when turning approved sources into batch videos
  const [batchChannelId, setBatchChannelId] = useState('');
  const [batchKind, setBatchKind] = useState('News Breakdown');
  const [batchAudience, setBatchAudience] = useState('Everyday curious viewers & beginners');
  const [batchCta, setBatchCta] = useState('Follow for daily verified breakdowns');
  const [batchAngle, setBatchAngle] = useState('');
  const [batchRollingDays, setBatchRollingDays] = useState(3);
  const [batchAutoRender, setBatchAutoRender] = useState(true);

  useEffect(() => {
    if (!niche && niches.length) {
      const preferred = channels[0]?.niche_id || niches.find((n) => n.name === 'Technology')?.id || niches[0].id;
      setNiche(String(preferred));
    }
  }, [niches, channels, niche]);

  useEffect(() => {
    if (!batchChannelId && channels.length) {
      setBatchChannelId(String(channels[0].id));
      if (channels[0].content_kind) setBatchKind(channels[0].content_kind);
      if (channels[0].audience) setBatchAudience(channels[0].audience);
    }
  }, [channels, batchChannelId]);

  const filtered = useMemo(() => {
    return trends.filter((t) => {
      if (statusFilter !== 'all' && t.review_status !== statusFilter) return false;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        return (
          (t.source_title || t.topic || '').toLowerCase().includes(q) ||
          (t.publisher || '').toLowerCase().includes(q) ||
          (t.summary || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [trends, search, statusFilter]);

  function toggleSelect(id) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function runBatchReview(reviewStatus) {
    if (!selectedIds.length) return;
    await act(async () => {
      const res = await api('/trends/review-batch', {
        method: 'POST',
        body: JSON.stringify({ trend_ids: selectedIds, review_status: reviewStatus }),
      });
      setNotice(`Marked ${res.updated} selected source(s) as ${reviewStatus}.`);
      if (reviewStatus === 'approved') {
        setShowBatchForm(true);
      }
    });
  }

  async function submitBatchFromSources(e) {
    e.preventDefault();
    if (!selectedIds.length || !batchChannelId) return;
    const queued = await act(async () => {
      const res = await api('/trends/create-batch', {
        method: 'POST',
        body: JSON.stringify({
          channel_id: Number(batchChannelId),
          trend_ids: selectedIds,
          content_kind: batchKind,
          audience: batchAudience,
          cta: batchCta,
          angle: batchAngle,
          rolling_window_days: Number(batchRollingDays),
          auto_render: batchAutoRender,
        }),
      });
      setShowBatchForm(false);
      setSelectedIds([]);
      setNotice(
        `Queued ${res.total_planned} batch video(s) across ${res.waves.length} rolling ${res.rolling_window_days}-day wave(s). Wave 1 scripts generate first, then videos render automatically.`,
      );
      return res;
    });
    if (queued?.batch_id) {
      onBatchQueued?.(queued.batch_id);
    }
  }

  return (
    <>
      <section className="panel trend-tools" style={{ flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h2>Source-linked discovery &amp; batch review</h2>
          <p>Fetches live RSS &amp; Google News sources. Select one or many sources to approve and build a rolling 3-day video batch.</p>
        </div>
        <div className="trend-controls" style={{ flexWrap: 'wrap' }}>
          <select value={niche} onChange={(e) => setNiche(e.target.value)}>
            <option value="">Choose niche</option>
            {niches.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </select>
          <input
            value={topicQuery}
            onChange={(e) => setTopicQuery(e.target.value)}
            placeholder="Optional topic angle (e.g. AI agents)"
            style={{ height: 34, border: '1px solid #2b2e39', background: '#0d0f15', borderRadius: 6, padding: '0 10px', color: '#e6e8f0', minWidth: 190 }}
          />
          <input
            value={feedUrl}
            onChange={(e) => setFeedUrl(e.target.value)}
            placeholder="Optional custom RSS/Atom HTTPS URL"
            style={{ height: 34, border: '1px solid #2b2e39', background: '#0d0f15', borderRadius: 6, padding: '0 10px', color: '#e6e8f0', minWidth: 210 }}
          />
          <button
            className="button primary"
            disabled={!niche || busy}
            onClick={() =>
              act(async () => {
                const res = await api(`/trends/discover/${niche}`, {
                  method: 'POST',
                  body: JSON.stringify({
                    feed_url: feedUrl.trim() || undefined,
                    topic_query: topicQuery.trim() || undefined,
                  }),
                });
                if (res.discovered === 0 && res.errors?.length) {
                  throw new Error(res.errors.join(' | '));
                }
                if (res.errors?.length) {
                  setNotice(`Discovered ${res.discovered} source(s). Feed note: ${res.errors[0]}`);
                }
              }, 'Sources refreshed')
            }
          >
            <RefreshCw size={15} /> Refresh Sources
          </button>
          <button
            className="button secondary"
            disabled={busy || trends.filter((t) => t.review_status === 'pending' && t.verified).length === 0}
            onClick={() =>
              act(
                () =>
                  api('/trends/approve-batch', {
                    method: 'POST',
                    body: JSON.stringify({ niche_id: niche ? Number(niche) : null }),
                  }),
                'Verified sources approved',
              )
            }
          >
            <CheckCircle2 size={14} /> Approve Verified
          </button>
        </div>
      </section>

      <div className="section-toolbar" style={{ gap: 10, flexWrap: 'wrap' }}>
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search title, publisher, summary…"
          style={{ height: 34, border: '1px solid #2b2e39', background: '#0d0f15', borderRadius: 6, padding: '0 10px', color: '#e6e8f0', minWidth: 220 }}
        />
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          style={{ height: 34, border: '1px solid #2b2e39', background: '#0d0f15', borderRadius: 6, padding: '0 10px', color: '#e6e8f0' }}
        >
          <option value="all">All review statuses</option>
          <option value="pending">Pending review</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
        </select>
        <button
          type="button"
          className="button secondary"
          disabled={filtered.length === 0}
          onClick={() => setSelectedIds(filtered.slice(0, 30).map((t) => t.id))}
        >
          Select Visible ({Math.min(30, filtered.length)})
        </button>
        {selectedIds.length > 0 && (
          <>
            <button type="button" className="button secondary" onClick={() => setSelectedIds([])}>
              Clear ({selectedIds.length})
            </button>
            <button type="button" className="button secondary" disabled={busy} onClick={() => runBatchReview('approved')}>
              <CheckCircle2 size={14} /> Approve Selected ({selectedIds.length})
            </button>
            <button type="button" className="button secondary" disabled={busy} onClick={() => runBatchReview('rejected')}>
              <XCircle size={14} /> Reject Selected
            </button>
            {channels.length > 0 && (
              <button type="button" className="button primary" disabled={busy} onClick={() => setShowBatchForm((v) => !v)}>
                <Sparkles size={14} /> Create Batch Videos ({selectedIds.length})
              </button>
            )}
          </>
        )}
      </div>

      {showBatchForm && selectedIds.length > 0 && channels.length > 0 && (
        <form className="panel" style={{ marginBottom: 14 }} onSubmit={submitBatchFromSources}>
          <div className="panel-header">
            <div>
              <h2>Batch Content Questions ({selectedIds.length} selected source{selectedIds.length === 1 ? '' : 's'})</h2>
              <p>Answer these quick questions so AI tailors every script in the batch and generates in rolling 3-day waves.</p>
            </div>
            <button type="button" className="delete-link" onClick={() => setShowBatchForm(false)}>
              Close
            </button>
          </div>
          <div className="form-grid" style={{ marginTop: 10 }}>
            <label>
              1. Which channel should receive this batch?
              <select value={batchChannelId} onChange={(e) => setBatchChannelId(e.target.value)} required>
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} · {c.platform}
                  </option>
                ))}
              </select>
            </label>
            <label>
              2. What video style / format should AI use?
              <select value={batchKind} onChange={(e) => setBatchKind(e.target.value)}>
                {CONTENT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
            <label>
              3. Who is your target audience?
              <input
                value={batchAudience}
                onChange={(e) => setBatchAudience(e.target.value)}
                placeholder="e.g. Tech beginners, developers, small business owners"
              />
            </label>
            <label>
              4. What goal / Call-To-Action (CTA) at the end?
              <input
                value={batchCta}
                onChange={(e) => setBatchCta(e.target.value)}
                placeholder="e.g. Subscribe for daily breakdowns / Comment your view"
              />
            </label>
            <label>
              5. Specific angle or question to highlight?
              <input
                value={batchAngle}
                onChange={(e) => setBatchAngle(e.target.value)}
                placeholder="e.g. Focus on practical impact for solo creators"
              />
            </label>
            <label>
              6. Rolling batch window (days per wave)
              <select value={batchRollingDays} onChange={(e) => setBatchRollingDays(Number(e.target.value))}>
                <option value={3}>Upcoming 3 days per wave (refills after 2 days)</option>
                <option value={2}>Upcoming 2 days per wave</option>
                <option value={5}>Upcoming 5 days per wave</option>
              </select>
            </label>
          </div>
          <div className="form-bottom">
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
              <input type="checkbox" checked={batchAutoRender} onChange={(e) => setBatchAutoRender(e.target.checked)} />
              <span>Auto-render 1080×1920 MP4 videos for each generated draft</span>
            </label>
            <button type="submit" className="button primary" disabled={busy}>
              <Sparkles size={14} /> Queue {selectedIds.length} Rolling Batch Video(s)
            </button>
          </div>
        </form>
      )}

      <section className="panel trend-table">
        {filtered.length ? (
          filtered.map((t) => {
            const isSelected = selectedIds.includes(t.id);
            return (
              <div className="trend-row" key={t.id} style={{ alignItems: 'flex-start' }}>
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => toggleSelect(t.id)}
                  aria-label={`Select ${t.source_title || t.topic}`}
                  style={{ marginTop: 4 }}
                />
                <div>
                  <b>{t.source_title || t.topic}</b>
                  <small>{t.summary || t.verification_note}</small>
                  <div className="meta-chips">
                    <span className="meta-chip">{t.publisher || 'Unknown publisher'}</span>
                    <span className={`meta-chip ${t.verified ? 'ok' : 'warn'}`}>
                      {t.verified ? 'Verified RSS source' : 'Unverified metadata'}
                    </span>
                    <span className="meta-chip">
                      Published: {t.published_at ? new Date(t.published_at).toLocaleString() : 'Unknown'}
                    </span>
                    <span className="meta-chip">Fetched: {new Date(t.fetched_at).toLocaleString()}</span>
                    <span className={`meta-chip ${t.review_status === 'approved' ? 'ok' : t.review_status === 'rejected' ? 'err' : ''}`}>
                      Review: {t.review_status}
                    </span>
                  </div>
                  <div className="draft-actions">
                    <button
                      className="button secondary"
                      disabled={busy}
                      onClick={() =>
                        act(
                          () => api(`/trends/${t.id}/review`, { method: 'PATCH', body: JSON.stringify({ review_status: 'approved' }) }),
                          'Source approved',
                        )
                      }
                    >
                      Approve Source
                    </button>
                    <button
                      className="button secondary"
                      disabled={busy}
                      onClick={() =>
                        act(
                          () => api(`/trends/${t.id}/review`, { method: 'PATCH', body: JSON.stringify({ review_status: 'rejected' }) }),
                          'Source rejected',
                        )
                      }
                    >
                      Reject
                    </button>
                    {channels.length > 0 && t.review_status !== 'rejected' && (
                      <button
                        className="text-button"
                        onClick={() =>
                          onDraftFromTrend({
                            id: String(t.id),
                            topic: t.source_title || t.topic,
                            channelId: t.channel_id ? String(t.channel_id) : '',
                          })
                        }
                      >
                        Answer Questions &amp; Create <ArrowUpRight size={12} />
                      </button>
                    )}
                  </div>
                </div>
                <a className="source-link" href={t.source_url} target="_blank" rel="noreferrer">
                  Source <ArrowUpRight size={12} />
                </a>
              </div>
            );
          })
        ) : (
          <Empty
            icon={FlaskConical}
            title="No matching sources"
            body="Choose a niche above and click Refresh Sources to fetch verified RSS & news topics."
          />
        )}
      </section>
    </>
  );
}

const CONTENT_KINDS = [
  'Educational Explainer',
  'News Breakdown',
  'Top Tips / Listicle',
  'Myth vs Fact',
  'Storytelling',
  'Tutorial / How-To',
  'Product & Tool Spotlight',
];

function ContentAndMediaManager({
  channels,
  trends,
  drafts,
  assets,
  settings,
  firebaseUser,
  preselectedTrend,
  onClearPreselectedTrend,
  onNavigateToQueue,
  onOpenPublishForDraft,
  onDownloadSrt,
  act,
  busy,
  setError,
  setNotice,
}) {
  const [channelId, setChannelId] = useState('');
  const [trendId, setTrendId] = useState('');
  const [topic, setTopic] = useState('');
  const [language, setLanguage] = useState('English');
  const [tone, setTone] = useState('Clear and informative');
  const [durationSeconds, setDurationSeconds] = useState(35);
  const [provider, setProvider] = useState(settings.llm_provider || 'gemini');
  const [models, setModels] = useState([]);
  const [selectedModel, setSelectedModel] = useState('');
  const [modelError, setModelError] = useState('');
  const [ollamaUrlInput, setOllamaUrlInput] = useState(settings.ollama_url || '');
  const [rights, setRights] = useState('user_owned');
  const [includeNarration, setIncludeNarration] = useState(true);
  const [subtitleStyle, setSubtitleStyle] = useState('Bold');
  const [previewUrls, setPreviewUrls] = useState({});

  // Guided production questions (when picking content or planning)
  const [contentKind, setContentKind] = useState('Educational Explainer');
  const [audience, setAudience] = useState('General viewers & beginners');
  const [cta, setCta] = useState('Subscribe & comment your thoughts');
  const [angle, setAngle] = useState('');

  // Rolling 3-Day Window Autopilot state
  const [planDays, setPlanDays] = useState(30);
  const [planPostsPerDay, setPlanPostsPerDay] = useState(1);
  const [planRollingWindowDays, setPlanRollingWindowDays] = useState(3);
  const [planContentKind, setPlanContentKind] = useState('Educational Explainer');
  const [planBrief, setPlanBrief] = useState('');
  const [planAutoResearch, setPlanAutoResearch] = useState(true);
  const [planAutoRender, setPlanAutoRender] = useState(true);

  useEffect(() => {
    setOllamaUrlInput(settings.ollama_url || '');
  }, [settings.ollama_url]);

  useEffect(() => {
    if (channels.length && !channelId) {
      setChannelId(String(channels[0].id));
      if (channels[0].content_kind) {
        setPlanContentKind(channels[0].content_kind);
        setContentKind(channels[0].content_kind);
      }
      if (channels[0].content_brief) setPlanBrief(channels[0].content_brief);
      if (channels[0].audience) setAudience(channels[0].audience);
      if (channels[0].subtitle_style) setSubtitleStyle(channels[0].subtitle_style);
    }
  }, [channels, channelId]);

  useEffect(() => {
    if (preselectedTrend) {
      if (preselectedTrend.channelId) setChannelId(preselectedTrend.channelId);
      if (preselectedTrend.id) setTrendId(preselectedTrend.id);
      if (preselectedTrend.topic) setTopic(preselectedTrend.topic);
      onClearPreselectedTrend?.();
    }
  }, [preselectedTrend]);

  async function fetchModels(targetProvider) {
    setModelError('');
    try {
      const res = await api(`/ai/models?provider=${encodeURIComponent(targetProvider)}`);
      const list = res.models || [];
      setModels(list);
      if (res.configured_model && (list.length === 0 || list.some((m) => m.id === res.configured_model))) {
        setSelectedModel(res.configured_model);
      } else if (list.length) {
        setSelectedModel(list[0].id);
      } else {
        setSelectedModel('');
      }
    } catch (err) {
      setModels([]);
      setModelError(err.message);
    }
  }

  useEffect(() => {
    fetchModels(provider);
  }, [provider, settings.free_tier_only, settings.ollama_url]);

  async function saveInlineOllamaUrl() {
    await act(async () => {
      await api('/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          llm_provider: 'ollama',
          ollama_url: ollamaUrlInput.trim(),
          ollama_model: selectedModel.trim() || undefined,
        }),
      });
      await fetchModels('ollama');
    }, 'Ollama URL saved & connection tested');
  }

  async function submitDraft(e, autoRenderAfter = false) {
    if (e) e.preventDefault();
    const renderInfo = await act(
      async () => {
        const created = await api('/content/generate', {
          method: 'POST',
          body: JSON.stringify({
            channel_id: Number(channelId),
            trend_id: trendId ? Number(trendId) : null,
            topic,
            content_kind: contentKind,
            audience,
            cta,
            angle,
            language,
            tone,
            duration_seconds: Number(durationSeconds),
            provider,
            model: selectedModel || undefined,
          }),
        });
        if (autoRenderAfter && created?.id) {
          const queued = await api(`/content/${created.id}/render`, {
            method: 'POST',
            body: JSON.stringify({
              include_narration: includeNarration,
              subtitle_style: subtitleStyle,
              async: true,
            }),
          });
          return queued;
        }
        return null;
      },
      autoRenderAfter
        ? 'Script drafted — rendering video with subtitles in Publishing & Queue'
        : 'Structured draft generated — review required before publishing',
    );
    setTopic('');
    if (autoRenderAfter && renderInfo?.queued) {
      onNavigateToQueue?.(renderInfo.batch_id || `single-${renderInfo.content_id}`);
    }
  }

  async function triggerAsyncRender(draft) {
    const queued = await act(
      () =>
        api(`/content/${draft.id}/render`, {
          method: 'POST',
          body: JSON.stringify({
            include_narration: includeNarration,
            subtitle_style: subtitleStyle,
            async: true,
          }),
        }),
      `Queued video render for "${draft.title}"`,
    );
    if (queued?.queued) {
      onNavigateToQueue?.(queued.batch_id || `single-${draft.id}`);
    }
  }

  async function submitMonthPlan(e) {
    e.preventDefault();
    const planned = await act(async () => {
      const res = await api(`/channels/${channelId}/plan-month`, {
        method: 'POST',
        body: JSON.stringify({
          days: Number(planDays),
          posts_per_day: Number(planPostsPerDay),
          rolling_window_days: Number(planRollingWindowDays),
          wave_lead_days: 1,
          content_kind: planContentKind,
          content_brief: planBrief,
          audience,
          cta,
          angle,
          language,
          tone,
          duration_seconds: Number(durationSeconds),
          subtitle_style: subtitleStyle,
          auto_research: planAutoResearch,
          auto_render: planAutoRender,
          include_narration: includeNarration,
          provider,
          model: selectedModel || undefined,
        }),
      });
      setNotice(
        `Planned ${res.total_planned} ${res.content_kind} video(s) across ${res.days} days (${res.waves.length} waves). Generating scripts first, then rendering videos in Publishing & Queue.`,
      );
      return res;
    });
    if (planned?.batch_id) {
      onNavigateToQueue?.(planned.batch_id);
    }
  }

  async function loadVideoPreview(draft) {
    try {
      setError('');
      if (draft.rendered_url) {
        try {
          const blobUrl = await fetchAuthenticatedBlobUrl(draft.rendered_url);
          setPreviewUrls((prev) => ({ ...prev, [draft.id]: blobUrl }));
          return;
        } catch (localErr) {
          if (!draft.staged_video_url) throw localErr;
        }
      }
      if (draft.staged_video_url) {
        setPreviewUrls((prev) => ({ ...prev, [draft.id]: draft.staged_video_url }));
      }
    } catch (err) {
      setError(err.message);
    }
  }

  async function stageDraftToDefaultBucket(draft) {
    if (!draft?.rendered_url) {
      throw new Error('Local rendered MP4 is missing on disk. Re-render this video before staging.');
    }
    const token = await getFreshIdToken(false);
    const resp = await fetch(draft.rendered_url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!resp.ok) throw new Error('Could not download rendered MP4 for staging.');
    const blob = await resp.blob();
    const { objectPath, downloadUrl } = await uploadVideoBlobToDefaultBucket(
      firebaseUser.uid,
      draft.channel_id,
      draft.id,
      blob,
    );
    return api(`/content/${draft.id}/stage`, {
      method: 'POST',
      body: JSON.stringify({ staged_video_url: downloadUrl, staged_storage_path: objectPath }),
    });
  }

  async function unstageDraftFromDefaultBucket(draft) {
    if (draft.staged_storage_path) {
      await deleteFromDefaultBucket(draft.staged_storage_path);
    }
    return api(`/content/${draft.id}/stage`, { method: 'DELETE' });
  }

  const approvedTrends = trends.filter((t) => t.review_status !== 'rejected');
  const activeBatches = useMemo(() => {
    const map = new Map();
    for (const d of drafts) {
      if (!d.batch_id) continue;
      if (d.status === 'canceled' || d.status === 'published') continue;
      const prev = map.get(d.batch_id) || { batchId: d.batch_id, activeCount: 0, channelId: d.channel_id };
      prev.activeCount++;
      map.set(d.batch_id, prev);
    }
    return Array.from(map.values());
  }, [drafts]);

  return (
    <div className="studio-grid">
      <section className="panel generator-form">
        <div className="panel-header">
          <div>
            <h2>Rolling Batch Autopilot &amp; Content Creator</h2>
            <p>Generates upcoming 3 days of videos first, schedules them, and automatically generates the next 3-day wave after 2 days.</p>
          </div>
        </div>

        <form onSubmit={submitMonthPlan} className="checklist" style={{ marginBottom: 16 }}>
          <b>Rolling Batch Planner (3-Day Waves)</b>
          <label>
            Channel
            <select
              required
              value={channelId}
              onChange={(e) => {
                setChannelId(e.target.value);
                const ch = channels.find((c) => String(c.id) === e.target.value);
                if (ch?.content_kind) setPlanContentKind(ch.content_kind);
                if (ch?.content_brief !== undefined) setPlanBrief(ch.content_brief || '');
              }}
            >
              <option value="">Select a channel</option>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {c.platform}
                </option>
              ))}
            </select>
          </label>
          <div className="two-col">
            <label>
              Content kind
              <select value={planContentKind} onChange={(e) => setPlanContentKind(e.target.value)}>
                {CONTENT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Total schedule horizon
              <select value={planDays} onChange={(e) => setPlanDays(Number(e.target.value))}>
                <option value={7}>7 days (1 Week)</option>
                <option value={14}>14 days (2 Weeks)</option>
                <option value={30}>30 days (1 Month · rolling waves)</option>
              </select>
            </label>
          </div>
          <div className="two-col">
            <label>
              Generation wave size
              <select value={planRollingWindowDays} onChange={(e) => setPlanRollingWindowDays(Number(e.target.value))}>
                <option value={3}>Upcoming 3 days / wave (next wave after 2 days)</option>
                <option value={2}>Upcoming 2 days / wave</option>
                <option value={5}>Upcoming 5 days / wave</option>
                <option value={7}>Upcoming 7 days / wave</option>
              </select>
            </label>
            <label>
              Videos per day
              <select value={planPostsPerDay} onChange={(e) => setPlanPostsPerDay(Number(e.target.value))}>
                <option value={1}>1 video / day</option>
                <option value={2}>2 videos / day</option>
              </select>
            </label>
          </div>
          <label>
            What kind of content / topic focus should AI create?
            <input
              value={planBrief}
              onChange={(e) => setPlanBrief(e.target.value)}
              placeholder="e.g. Daily AI coding tips, tech product updates, cricket analysis"
            />
          </label>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
              <input type="checkbox" checked={planAutoResearch} onChange={(e) => setPlanAutoResearch(e.target.checked)} />
              <span>Auto-research live RSS</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 }}>
              <input type="checkbox" checked={planAutoRender} onChange={(e) => setPlanAutoRender(e.target.checked)} />
              <span>Auto-render 1080×1920 MP4</span>
            </label>
          </div>
          <button className="button primary wide" disabled={!channelId || busy}>
            <Sparkles size={15} /> Plan {planDays} Days (Generate First {Math.min(planDays, planRollingWindowDays)} Days Now)
          </button>
        </form>

        {activeBatches.length > 0 && (
          <div className="checklist" style={{ marginBottom: 16 }}>
            <b>Active Planned Batches (Flexible Cancel)</b>
            {activeBatches.map((b) => (
              <div className="checklist-item" key={b.batchId}>
                <span>
                  <code>{b.batchId}</code> · {b.activeCount} active item(s)
                </span>
                <button
                  type="button"
                  className="delete-link"
                  disabled={busy}
                  onClick={() => act(() => api(`/batches/${b.batchId}/cancel`, { method: 'POST' }), `Batch ${b.batchId} canceled`)}
                >
                  <XCircle size={13} /> Cancel Batch
                </button>
              </div>
            ))}
          </div>
        )}

        <form onSubmit={(e) => submitDraft(e, false)}>
          <b>Single Video Draft &amp; Guided Questions</b>
          <label>
            Destination channel
            <select required value={channelId} onChange={(e) => setChannelId(e.target.value)}>
              <option value="">Select a channel</option>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {c.platform}
                </option>
              ))}
            </select>
          </label>
          <label>
            Optional source link (Research &amp; Review)
            <select
              value={trendId}
              onChange={(e) => {
                setTrendId(e.target.value);
                const found = approvedTrends.find((t) => String(t.id) === e.target.value);
                if (found && !topic) setTopic(found.source_title || found.topic);
              }}
            >
              <option value="">No external source attached</option>
              {approvedTrends.map((t) => (
                <option key={t.id} value={t.id}>
                  [{t.review_status}] {t.source_title || t.topic}
                </option>
              ))}
            </select>
          </label>
          <label>
            Topic
            <input value={topic} onChange={(e) => setTopic(e.target.value)} minLength={3} required placeholder="Topic for this short video" />
          </label>
          <div className="two-col">
            <label>
              AI Provider
              <select value={provider} onChange={(e) => setProvider(e.target.value)}>
                <option value="gemini">Google Gemini SDK</option>
                <option value="ollama">Local Ollama</option>
              </select>
            </label>
            <label>
              Model ID ({provider === 'gemini' ? 'GEMINI_MODEL' : 'OLLAMA_MODEL'})
              {models.length > 0 ? (
                <select value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)}>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  value={selectedModel}
                  onChange={(e) => setSelectedModel(e.target.value)}
                  placeholder={provider === 'gemini' ? 'Set GEMINI_MODEL or check API key' : 'e.g. llama3.2'}
                />
              )}
            </label>
          </div>
          {provider === 'ollama' && (
            <div className="checklist" style={{ marginTop: 8, marginBottom: 8 }}>
              <b>Ollama Endpoint / Tunnel URL</b>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  style={{ flex: 1, minWidth: 220 }}
                  value={ollamaUrlInput}
                  onChange={(e) => setOllamaUrlInput(e.target.value)}
                  placeholder="https://your-tunnel.trycloudflare.com or http://127.0.0.1:11434"
                />
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy || !ollamaUrlInput.trim()}
                  onClick={saveInlineOllamaUrl}
                >
                  <RefreshCw size={13} /> Save &amp; Load Models
                </button>
              </div>
              <small className="muted">
                Using Cloudflare Tunnel on Windows? Run: <code>cloudflared tunnel --url http://localhost:11434 --http-host-header="localhost:11434"</code>
              </small>
            </div>
          )}
          {modelError && (
            <div className="error-banner">
              <AlertTriangle size={14} />
              <span>{modelError}</span>
            </div>
          )}
          <div className="two-col">
            <label>
              Language
              <select value={language} onChange={(e) => setLanguage(e.target.value)}>
                {['English', 'Hindi', 'Hinglish', 'Spanish'].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
            <label>
              Target duration (seconds)
              <input type="number" min={10} max={180} value={durationSeconds} onChange={(e) => setDurationSeconds(e.target.value)} />
            </label>
          </div>
          <div className="checklist" style={{ marginTop: 8, marginBottom: 8 }}>
            <b>Relevant Content Questions (shapes the script &amp; hook)</b>
            <div className="two-col">
              <label>
                Format / Style
                <select value={contentKind} onChange={(e) => setContentKind(e.target.value)}>
                  {CONTENT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Target Audience
                <input value={audience} onChange={(e) => setAudience(e.target.value)} placeholder="Who is watching?" />
              </label>
            </div>
            <label>
              What angle or viewer question should this video answer?
              <input
                value={angle}
                onChange={(e) => setAngle(e.target.value)}
                placeholder="e.g. Why this matters for beginners in 2026"
              />
            </label>
            <div className="two-col">
              <label>
                Call-to-Action (CTA)
                <input value={cta} onChange={(e) => setCta(e.target.value)} placeholder="e.g. Subscribe / Comment" />
              </label>
              <label>
                Tone
                <input value={tone} onChange={(e) => setTone(e.target.value)} />
              </label>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="submit" className="button secondary" style={{ flex: 1 }} disabled={!channelId || !topic || busy}>
              <Sparkles size={15} /> Draft Only
            </button>
            <button
              type="button"
              className="button primary"
              style={{ flex: 1 }}
              disabled={!channelId || !topic || busy}
              onClick={() => submitDraft(null, true)}
            >
              <Video size={15} /> Create &amp; Render Video
            </button>
          </div>
        </form>

        <div className="asset-upload">
          <b>Voiceover, Relatable Scene Visuals &amp; Footage (Optional Clips · {assets.length} uploaded)</b>
          <p className="muted" style={{ fontSize: 11, margin: '4px 0' }}>
            Upload your own clips below, or leave empty to automatically synthesize synchronous 1080×1920 relatable scene photos &amp; topic visuals synced to spoken narration.
          </p>
          <div className="meta-chips">
            <span className={`meta-chip ${settings.toolchain?.ffmpegAvailable ? 'ok' : 'err'}`}>
              {settings.toolchain?.ffmpegAvailable
                ? `FFmpeg ready (${settings.toolchain.recommendedEncoder})`
                : 'FFmpeg not detected'}
            </span>
            <span className="meta-chip ok">
              Default Bucket: {settings.storage?.defaultBucket || defaultStorageBucket || 'None'}
            </span>
            <span className={`meta-chip ${includeNarration ? 'ok' : 'warn'}`}>
              {includeNarration
                ? `Voice + Visuals: Synced (${settings.tts_voice || 'Kore'})`
                : 'Captions: estimated from script pacing'}
            </span>
          </div>
          <div className="two-col" style={{ marginTop: 8, marginBottom: 6 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
              <input type="checkbox" checked={includeNarration} onChange={(e) => setIncludeNarration(e.target.checked)} />
              <span>Include free Gemini 3.8 Flash-Lite TTS voiceover during render</span>
            </label>
            <label>
              Voiceover Speaker (Free Tier)
              <select
                value={settings.tts_voice || 'Kore'}
                disabled={busy || !includeNarration}
                onChange={(e) =>
                  act(
                    () =>
                      api('/settings', {
                        method: 'PATCH',
                        body: JSON.stringify({ tts_provider: 'gemini', tts_voice: e.target.value }),
                      }),
                    `Voiceover speaker set to ${e.target.value}`,
                  )
                }
              >
                {['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'].map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="two-col" style={{ marginTop: 6 }}>
            <label>
              Rights declaration
              <select value={rights} onChange={(e) => setRights(e.target.value)}>
                <option value="user_owned">User owned footage</option>
                <option value="licensed">Licensed stock/music</option>
                <option value="original_ai">Original AI media</option>
              </select>
            </label>
            <label>
              Burned-in &amp; .srt Subtitle Style
              <select value={subtitleStyle} onChange={(e) => setSubtitleStyle(e.target.value)}>
                <option value="Bold">Bold (High-visibility Shorts/Reels)</option>
                <option value="High Contrast">High Contrast (Boxed captions)</option>
                <option value="Minimal">Minimal Clean</option>
                <option value="None">None (.srt file only)</option>
              </select>
            </label>
          </div>
          <input
            type="file"
            accept=".mp4,.mov,.mkv,.webm,video/mp4,video/quicktime,video/webm,video/x-matroska"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (!file || !channelId) return;
              const form = new FormData();
              form.append('channel_id', channelId);
              form.append('rights', rights);
              form.append('file', file);
              const token = await getFreshIdToken(false);
              await act(
                () =>
                  fetch('/api/assets/import', {
                    method: 'POST',
                    headers: token ? { Authorization: `Bearer ${token}` } : {},
                    body: form,
                  }).then(async (r) => {
                    if (!r.ok) throw new Error((await r.json()).detail || 'Import failed');
                    return r.json();
                  }),
                'Owned footage imported',
              );
              e.target.value = '';
            }}
          />
          {assets.map((a) => (
            <div key={a.id} className="checklist-item">
              <span>
                #{a.id} · {a.metadata?.filename} ({a.rights}, {a.duration_seconds ? `${a.duration_seconds}s` : 'duration n/a'})
              </span>
              <button
                type="button"
                className="delete-link"
                onClick={() => act(() => api(`/assets/${a.id}`, { method: 'DELETE' }), 'Asset deleted')}
              >
                <Trash2 size={12} /> Remove
              </button>
            </div>
          ))}
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Drafts, fact-check review & rendering ({drafts.length})</h2>
            <p>Review claims & cited URLs, approve content, and render vertical 1080×1920 MP4 exports.</p>
          </div>
        </div>
        {drafts.length ? (
          drafts.map((d) => (
            <article className="draft" key={d.id} style={{ flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', gap: 8 }}>
                <div>
                  <b>{d.title}</b>
                  <div style={{ fontSize: 10, color: '#8d91a3', marginTop: 2 }}>
                    Channel #{d.channel_id} · {d.provider_name}:{d.model_id} · {d.duration_seconds}s · {d.status}
                  </div>
                </div>
                <span className={`badge ${d.approval_status === 'approved' ? 'active' : 'paused'}`}>
                  {d.approval_status}
                </span>
              </div>

              <div className="draft-detail-box" style={{ width: '100%' }}>
                {d.hook && (
                  <div>
                    <h4>Hook</h4>
                    <span>{d.hook}</span>
                  </div>
                )}
                <div>
                  <h4>Script</h4>
                  <span style={{ whiteSpace: 'pre-wrap' }}>{d.script}</span>
                </div>
                {d.sourced_facts?.length > 0 && (
                  <div>
                    <h4>Sourced Facts</h4>
                    <ul>
                      {d.sourced_facts.map((sf, idx) => (
                        <li key={idx}>
                          {sf.fact} ({sf.source_url})
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {d.creative_suggestions?.length > 0 && (
                  <div>
                    <h4>Creative Suggestions</h4>
                    <ul>
                      {d.creative_suggestions.map((cs, idx) => (
                        <li key={idx}>{cs}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {d.claims_to_check?.length > 0 && (
                  <div>
                    <h4>Claims Needing Verification</h4>
                    <ul>
                      {d.claims_to_check.map((cl, idx) => (
                        <li key={idx}>{cl}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {d.cited_source_urls?.length > 0 && (
                  <div>
                    <h4>Cited Source URLs</h4>
                    <ul>
                      {d.cited_source_urls.map((u, idx) => (
                        <li key={idx}>
                          <a className="source-link" href={u} target="_blank" rel="noreferrer">
                            {u}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              <div className="draft-actions">
                <button
                  className="button primary"
                  disabled={busy || d.approval_status === 'approved'}
                  onClick={() =>
                    act(
                      () => api(`/content/${d.id}/approve`, { method: 'POST', body: JSON.stringify({ approval_status: 'approved' }) }),
                      'Draft approved',
                    )
                  }
                >
                  <CheckCircle2 size={14} /> Approve Draft
                </button>
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() =>
                    act(
                      () => api(`/content/${d.id}/approve`, { method: 'POST', body: JSON.stringify({ approval_status: 'rejected' }) }),
                      'Draft marked rejected',
                    )
                  }
                >
                  <XCircle size={14} /> Reject
                </button>
                <button
                  className="button secondary"
                  disabled={busy || d.status === 'canceled' || d.status === 'published' || d.status === 'rendering'}
                  onClick={() => triggerAsyncRender(d)}
                >
                  <Video size={14} /> {d.status === 'rendering' ? 'Rendering…' : 'Render MP4'}
                </button>
                {d.status !== 'canceled' && d.status !== 'published' && (
                  <button
                    className="delete-link"
                    disabled={busy}
                    onClick={() => act(() => api(`/content/${d.id}/cancel`, { method: 'POST' }), `Canceled draft #${d.id}`)}
                  >
                    <XCircle size={13} /> Cancel Item
                  </button>
                )}
                {d.subtitle_url && (
                  <button className="button secondary" onClick={() => onDownloadSrt(d.subtitle_url, d.id)}>
                    <Download size={13} /> .srt Subtitles
                  </button>
                )}
                {(d.rendered_url || d.staged_video_url) && (
                  <>
                    <button
                      type="button"
                      className="button primary"
                      onClick={() => onOpenPublishForDraft?.(d.id)}
                    >
                      <Send size={13} /> Upload / Publish
                    </button>
                    <button className="button secondary" onClick={() => loadVideoPreview(d)}>
                      Preview Video
                    </button>
                  </>
                )}
                {d.staged_video_url ? (
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={() => act(() => unstageDraftFromDefaultBucket(d), 'Removed staged MP4 from default bucket')}
                  >
                    Unstage Bucket File
                  </button>
                ) : (
                  d.rendered_url && (
                    <button
                      className="button secondary"
                      disabled={busy}
                      onClick={() =>
                        act(() => stageDraftToDefaultBucket(d), `Staged MP4 to default bucket (${defaultStorageBucket})`)
                      }
                    >
                      Stage to Default Bucket
                    </button>
                  )
                )}
                {d.rendered_url && (
                  <>
                    {settings.gemini_configured && (
                      <button
                        className="button secondary"
                        disabled={busy}
                        onClick={() =>
                          act(
                            () => api(`/content/${d.id}/gemini-stage`, { method: 'POST' }),
                            'Uploaded rendered MP4 to free Gemini Files bucket (48h)',
                          )
                        }
                      >
                        Stage to Gemini Files
                      </button>
                    )}
                    <button
                      className="delete-link"
                      onClick={() => act(() => api(`/content/${d.id}/render`, { method: 'DELETE' }), 'Render export removed')}
                    >
                      Clean export
                    </button>
                  </>
                )}
              </div>
              {(d.staged_video_url || d.gemini_file_uri) && (
                <div className="meta-chips" style={{ marginTop: 4 }}>
                  {d.staged_video_url && <span className="meta-chip ok">Default Bucket Staged (HTTPS ready)</span>}
                  {d.gemini_file_uri && <span className="meta-chip ok">Gemini Files Staged (48h)</span>}
                </div>
              )}
              {previewUrls[d.id] && (
                <div>
                  <video className="video-preview" controls src={previewUrls[d.id]} />
                  <a className="text-button" href={previewUrls[d.id]} download={`content-${d.id}.mp4`}>
                    <Download size={13} /> Download MP4
                  </a>
                </div>
              )}
            </article>
          ))
        ) : (
          <Empty icon={Clapperboard} title="No drafts yet" body="Choose a channel and topic on the left to generate a structured script." />
        )}
      </section>
    </div>
  );
}

function PublishingAndQueue({
  channels,
  drafts,
  jobs,
  batches,
  focusedBatchId,
  focusedDraftId,
  onClearFocusedDraft,
  onNavigatePage,
  published,
  dashboard,
  settings,
  firebaseUser,
  onDownloadSrt,
  act,
  busy,
}) {
  const [selectedDraftId, setSelectedDraftId] = useState('');
  const [privacyStatus, setPrivacyStatus] = useState('private');
  const [publishAt, setPublishAt] = useState('');
  const [confirmLive, setConfirmLive] = useState(false);
  const [publishError, setPublishError] = useState('');
  const [publishNotice, setPublishNotice] = useState('');
  const publishControlsRef = useRef(null);

  // Subtitle & Caption controls for Video / Shorts / Reels upload
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadCaption, setUploadCaption] = useState('');
  const [uploadSubtitles, setUploadSubtitles] = useState(true);
  const [subtitleLanguage, setSubtitleLanguage] = useState('English');
  const [showSrtEditor, setShowSrtEditor] = useState(false);
  const [srtDraftText, setSrtDraftText] = useState('');

  const selectedDraft = drafts.find((d) => String(d.id) === selectedDraftId);
  const selectedChannel = selectedDraft ? channels.find((c) => c.id === selectedDraft.channel_id) : null;

  function focusDraftForUpload(draftId) {
    setSelectedDraftId(String(draftId));
    setPublishError('');
    setPublishNotice('');
    setTimeout(() => {
      try {
        publishControlsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch {
        // ignore
      }
    }, 60);
  }

  useEffect(() => {
    if (!focusedDraftId) return;
    focusDraftForUpload(focusedDraftId);
    onClearFocusedDraft?.();
  }, [focusedDraftId]);

  useEffect(() => {
    setPublishError('');
    setPublishNotice('');
    if (!selectedDraft) {
      setUploadTitle('');
      setUploadCaption('');
      setSrtDraftText('');
      return;
    }
    setUploadTitle(selectedDraft.title || '');
    const tags = (selectedDraft.hashtags || []).join(' ');
    const defaultCap =
      selectedDraft.caption_text ||
      (selectedChannel?.platform === 'instagram'
        ? `${selectedDraft.title || ''}\n\n${selectedDraft.description || ''}\n\n${tags}`
        : `${selectedDraft.description || ''}\n\n${tags}`
      ).trim();
    setUploadCaption(defaultCap);
    setSubtitleLanguage(selectedDraft.language || 'English');
    setSrtDraftText('');
    setShowSrtEditor(false);
  }, [selectedDraftId]);

  async function loadSrtForEditor() {
    if (!selectedDraft?.subtitle_url) return;
    const token = await getFreshIdToken(false);
    const resp = await fetch(selectedDraft.subtitle_url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (resp.ok) {
      setSrtDraftText(await resp.text());
    }
    setShowSrtEditor(true);
  }

  async function saveUploadMetadata() {
    if (!selectedDraft) return;
    setPublishError('');
    await act(
      () =>
        api(`/content/${selectedDraft.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            caption_text: uploadCaption,
            ...(showSrtEditor && srtDraftText.trim() ? { srt_content: srtDraftText } : {}),
          }),
        }),
      'Upload caption & subtitles saved',
    );
  }

  async function publishInstagramWithDefaultBucket(draft) {
    if (!draft.rendered_url && !draft.staged_video_url) {
      throw new Error('Render an MP4 video for this draft before uploading to Instagram.');
    }
    if (
      !settings.simulation_mode &&
      (settings.storage?.provider === 'firebase_default' || settings.storage?.provider === 'gemini_files') &&
      !draft.staged_video_url
    ) {
      const token = await getFreshIdToken(false);
      const resp = await fetch(draft.rendered_url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!resp.ok) {
        throw new Error('Could not read rendered MP4 before staging. Re-render the video and retry.');
      }
      const blob = await resp.blob();
      const { objectPath, downloadUrl } = await uploadVideoBlobToDefaultBucket(
        firebaseUser.uid,
        draft.channel_id,
        draft.id,
        blob,
      );
      await api(`/content/${draft.id}/stage`, {
        method: 'POST',
        body: JSON.stringify({ staged_video_url: downloadUrl, staged_storage_path: objectPath }),
      });
    }
    return api(`/publish/instagram/${draft.id}`, {
      method: 'POST',
      body: JSON.stringify({
        confirm_live: confirmLive,
        caption: uploadCaption || undefined,
        include_subtitles_in_caption: uploadSubtitles,
      }),
    });
  }

  async function handlePublishSubmit() {
    if (!selectedDraft || !selectedChannel) return;
    setPublishError('');
    setPublishNotice('');

    const hasVideoReady = Boolean(selectedDraft.rendered_url || selectedDraft.staged_video_url);
    if (!hasVideoReady) {
      setPublishError('Render a vertical MP4 video first before uploading (click "Queue Render MP4" in the checklist above).');
      return;
    }
    if (!selectedChannel.connected) {
      setPublishError(`Connect your ${selectedChannel.platform} channel via OAuth in Channel Manager before uploading.`);
      return;
    }
    if (selectedDraft.approval_status !== 'approved') {
      setPublishError('This draft is not approved yet. Click "Approve Draft Now" in the checklist above first.');
      return;
    }
    if (!settings.simulation_mode && !confirmLive) {
      setPublishError('Tick the confirmation checkbox above before publishing live.');
      return;
    }

    const res = await act(async () => {
      try {
        if (selectedChannel.platform === 'youtube') {
          return await api(`/publish/youtube/${selectedDraft.id}`, {
            method: 'POST',
            body: JSON.stringify({
              privacy_status: privacyStatus,
              publish_at: publishAt ? new Date(publishAt).toISOString() : null,
              confirm_live: confirmLive,
              title: uploadTitle || undefined,
              caption_text: uploadCaption || undefined,
              upload_subtitles: uploadSubtitles,
              subtitle_language: subtitleLanguage,
              srt_content: showSrtEditor && srtDraftText.trim() ? srtDraftText : undefined,
            }),
          });
        }
        return await publishInstagramWithDefaultBucket(selectedDraft);
      } catch (err) {
        setPublishError(err?.message || 'Upload failed.');
        throw err;
      }
    }, settings.simulation_mode ? 'Simulation completed (not sent to platform)' : 'Video upload completed');

    if (res) {
      setPublishNotice(
        res.message ||
          (res.platform_url
            ? `Uploaded successfully: ${res.platform_url}`
            : settings.simulation_mode
              ? 'Simulation succeeded. Switch off Simulation Mode in the checklist above to upload live.'
              : 'Video uploaded successfully.'),
      );
    }
  }

  const orderedBatches = useMemo(() => {
    if (!focusedBatchId) return batches;
    return [...batches].sort((a, b) => (a.batch_id === focusedBatchId ? -1 : b.batch_id === focusedBatchId ? 1 : 0));
  }, [batches, focusedBatchId]);

  const ytHasCaptionScope = Boolean(
    selectedChannel?.granted_scopes?.includes('youtube.force-ssl') ||
      selectedChannel?.granted_scopes?.includes('youtubepartner'),
  );
  const ytHasUploadScope = Boolean(selectedChannel?.granted_scopes?.includes('youtube.upload'));
  const igHasPublishScope = Boolean(selectedChannel?.granted_scopes?.includes('instagram_business_content_publishing'));
  const draftHasMp4 = Boolean(selectedDraft?.rendered_url || selectedDraft?.staged_video_url);

  return (
    <>
      <section className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-header">
          <div>
            <h2>Batch-Wise Pipeline Progress (Scripts First → Video Renders)</h2>
            <p>
              Tracks each batch &amp; render wave live: all wave scripts generate first, then videos render with burned-in &amp; .srt subtitles.
            </p>
          </div>
          <span className="meta-chip ok">{orderedBatches.length} batch / render group(s)</span>
        </div>
        {orderedBatches.length ? (
          <div className="batch-list">
            {orderedBatches.map((b) => {
              const scriptsDone = b.scripts_completed >= b.total_items - b.canceled_count && b.total_items > b.canceled_count;
              const videosDone = b.videos_completed >= b.total_items - b.canceled_count && b.total_items > b.canceled_count;
              const phaseLabel =
                b.current_phase === 'generating_scripts'
                  ? '1/3 Generating Scripts'
                  : b.current_phase === 'rendering_videos'
                    ? '2/3 Rendering Videos'
                    : b.current_phase === 'completed'
                      ? 'Completed (Ready to Publish)'
                      : b.current_phase === 'published'
                        ? 'Published'
                        : b.current_phase === 'canceled'
                          ? 'Canceled'
                          : b.current_phase === 'failed'
                            ? 'Attention Needed'
                            : 'Scripts Ready';

              return (
                <article
                  key={b.batch_id}
                  className={`batch-card ${focusedBatchId === b.batch_id ? 'focused' : ''}`}
                >
                  <div className="batch-head">
                    <div>
                      <b>
                        {b.is_batch ? `Batch ${b.batch_id}` : `Video #${b.items[0]?.id}`} · {b.channel_name} ({b.platform})
                      </b>
                      <div className="muted" style={{ marginTop: 2 }}>
                        {b.content_kind ? `${b.content_kind} · ` : ''}
                        {b.videos_completed}/{b.total_items} videos completed · {b.scripts_completed}/{b.total_items} scripts done
                        {b.failed_count > 0 ? ` · ${b.failed_count} failed` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span
                        className={`badge ${
                          b.current_phase === 'completed' || b.current_phase === 'published'
                            ? 'active'
                            : 'paused'
                        }`}
                      >
                        {(b.current_phase === 'generating_scripts' || b.current_phase === 'rendering_videos') && (
                          <LoaderCircle size={12} className="spin" style={{ marginRight: 4, verticalAlign: 'middle' }} />
                        )}
                        {phaseLabel} ({b.overall_progress}%)
                      </span>
                      {b.is_batch && b.current_phase !== 'canceled' && b.current_phase !== 'published' && (
                        <button
                          type="button"
                          className="delete-link"
                          disabled={busy}
                          onClick={() =>
                            act(() => api(`/batches/${b.batch_id}/cancel`, { method: 'POST' }), `Batch ${b.batch_id} canceled`)
                          }
                        >
                          <XCircle size={13} /> Cancel Batch
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${b.overall_progress}%` }} />
                  </div>

                  <div className="phase-pills">
                    <div className={`phase-pill ${scriptsDone ? 'done' : b.current_phase === 'generating_scripts' ? 'active' : ''}`}>
                      <span>1. Scripts Rendered</span>
                      <b>
                        {b.scripts_completed}/{b.total_items}
                      </b>
                    </div>
                    <div className={`phase-pill ${videosDone ? 'done' : b.current_phase === 'rendering_videos' ? 'active' : ''}`}>
                      <span>2. Videos + Subtitles</span>
                      <b>
                        {b.videos_completed}/{b.total_items}
                      </b>
                    </div>
                    <div className={`phase-pill ${b.published_count === b.total_items ? 'done' : ''}`}>
                      <span>3. Approved / Published</span>
                      <b>
                        {b.approved_count} ok · {b.published_count} live
                      </b>
                    </div>
                  </div>

                  {b.waves?.length > 1 && (
                    <div className="meta-chips" style={{ margin: 0 }}>
                      {b.waves.map((w) => (
                        <span className="meta-chip" key={w.wave_index}>
                          Wave {w.wave_index + 1}: {w.scripts_done}/{w.total} scripts · {w.videos_done}/{w.total} videos
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="batch-items-list">
                    {b.items.map((it) => (
                      <div className="batch-item-row" key={it.id}>
                        <div style={{ minWidth: 200, flex: 1 }}>
                          <b>
                            #{it.id} · {it.title}
                          </b>
                          <div className="muted">
                            Script: {it.has_script ? 'Done' : it.status === 'canceled' ? 'Canceled' : 'Pending'} · Video:{' '}
                            {it.rendered_url || it.staged_video_url
                              ? `${it.rendered_url ? 'Rendered' : 'Cloud Staged'} (${it.subtitle_style} captions)`
                              : it.job_type === 'render' && it.job_status === 'running'
                                ? `Rendering ${it.job_progress}%`
                                : it.job_type === 'render' && it.job_status === 'pending'
                                  ? it.job_error
                                    ? `Retry queued (${it.job_progress}%)`
                                    : 'Queued for render'
                                  : it.job_type === 'render' && it.job_status === 'failed'
                                    ? 'Failed'
                                    : it.status}
                            {it.job_error ? ` · ${it.job_error}` : ''}
                          </div>
                          {!it.rendered_url && !it.staged_video_url && it.job_type === 'render' && it.job_status === 'running' && (
                            <div className="progress-track" style={{ marginTop: 4, height: 5 }}>
                              <div className="progress-fill" style={{ width: `${Math.max(4, it.job_progress || 0)}%` }} />
                            </div>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          {it.subtitle_url && (
                            <button
                              type="button"
                              className="button secondary"
                              onClick={() => onDownloadSrt(it.subtitle_url, it.id)}
                            >
                              <Download size={12} /> .srt
                            </button>
                          )}
                          {(it.rendered_url || it.staged_video_url) && (
                            <button
                              type="button"
                              className="button primary"
                              onClick={() => focusDraftForUpload(it.id)}
                            >
                              Upload / Captions
                            </button>
                          )}
                          {it.status !== 'canceled' && it.status !== 'published' && (
                            <button
                              type="button"
                              className="delete-link"
                              disabled={busy}
                              onClick={() =>
                                act(() => api(`/content/${it.id}/cancel`, { method: 'POST' }), `Canceled #${it.id}`)
                              }
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="muted" style={{ marginTop: 10 }}>
            No batch or render runs yet. Click "Create &amp; Render Video" or "Plan 30 Days" to start.
          </p>
        )}
      </section>

      <div className="two-col" ref={publishControlsRef}>
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Explicit Publish Controls &amp; Subtitles / Captions</h2>
              <p>Simulation mode is {settings.simulation_mode ? 'ON' : 'OFF'}. Review video caption, hashtags, and .srt closed captions before uploading.</p>
            </div>
          </div>

          <div className="auth-form" style={{ marginTop: 14 }}>
            <label className="auth-field">
              Select rendered & approved draft
              <select value={selectedDraftId} onChange={(e) => setSelectedDraftId(e.target.value)}>
                <option value="">Choose a draft…</option>
                {drafts.map((d) => (
                  <option key={d.id} value={d.id}>
                    #{d.id} · {d.title} [{d.approval_status}] {d.rendered_url || d.staged_video_url ? '· MP4 ready' : '· Not rendered'}
                  </option>
                ))}
              </select>
            </label>

            {selectedDraft && (
              <>
                {selectedChannel?.platform === 'youtube' && (
                  <label className="auth-field">
                    Upload Title (YouTube / Shorts, max 100 chars)
                    <input value={uploadTitle} maxLength={100} onChange={(e) => setUploadTitle(e.target.value)} />
                  </label>
                )}

                <label className="auth-field">
                  {selectedChannel?.platform === 'youtube'
                    ? 'YouTube Description, Caption & Hashtags'
                    : 'Instagram Reel Caption & Hashtags'}
                  <textarea
                    rows={4}
                    value={uploadCaption}
                    onChange={(e) => setUploadCaption(e.target.value)}
                    placeholder="Edit caption, description, and hashtags before uploading…"
                  />
                </label>

                <div className="checklist">
                  <div className="checklist-item" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <span>
                      <b>Subtitles &amp; Captions (.srt)</b> — Style: <code>{selectedDraft.subtitle_style || 'Bold'}</code>
                    </span>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {selectedDraft.subtitle_url && (
                        <>
                          <button
                            type="button"
                            className="button secondary"
                            onClick={() => (showSrtEditor ? setShowSrtEditor(false) : loadSrtForEditor())}
                          >
                            {showSrtEditor ? 'Hide .srt' : 'Edit .srt Captions'}
                          </button>
                          <button
                            type="button"
                            className="button secondary"
                            onClick={() => onDownloadSrt(selectedDraft.subtitle_url, selectedDraft.id)}
                          >
                            <Download size={12} /> Download .srt
                          </button>
                        </>
                      )}
                      <button type="button" className="button secondary" disabled={busy} onClick={saveUploadMetadata}>
                        Save Caption
                      </button>
                    </div>
                  </div>

                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
                    <input type="checkbox" checked={uploadSubtitles} onChange={(e) => setUploadSubtitles(e.target.checked)} />
                    <span>
                      {selectedChannel?.platform === 'youtube'
                        ? 'Upload native .srt Closed Caption track to YouTube on publish (plus burned-in captions)'
                        : 'Include script caption transcript in Instagram Reel caption if needed'}
                    </span>
                  </label>

                  {selectedChannel?.platform === 'youtube' && uploadSubtitles && (
                    <div className="meta-chips" style={{ margin: 0 }}>
                      <span className={`meta-chip ${ytHasCaptionScope ? 'ok' : 'warn'}`}>
                        {ytHasCaptionScope
                          ? 'YouTube CC upload scope granted (youtube.force-ssl)'
                          : 'Burned-in captions ready · Reconnect YouTube OAuth to upload native .srt CC track'}
                      </span>
                    </div>
                  )}

                  {selectedChannel?.platform === 'youtube' && (
                    <label className="auth-field">
                      Subtitle / Audio Language
                      <select value={subtitleLanguage} onChange={(e) => setSubtitleLanguage(e.target.value)}>
                        {['English', 'Hindi', 'Hinglish', 'Spanish'].map((x) => (
                          <option key={x} value={x}>
                            {x}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                  {showSrtEditor && (
                    <label className="auth-field">
                      SRT Subtitle Cue Editor
                      <textarea
                        rows={6}
                        value={srtDraftText}
                        onChange={(e) => setSrtDraftText(e.target.value)}
                        style={{ fontFamily: 'monospace', fontSize: 11 }}
                      />
                    </label>
                  )}
                </div>
              </>
            )}

            {selectedChannel?.platform === 'youtube' && (
              <>
                <label className="auth-field">
                  YouTube Privacy (defaults to private)
                  <select value={privacyStatus} onChange={(e) => setPrivacyStatus(e.target.value)}>
                    <option value="private">Private (Recommended default)</option>
                    <option value="unlisted">Unlisted</option>
                    <option value="public">Public</option>
                  </select>
                </label>
                <label className="auth-field">
                  Optional Scheduled publishAt (only when privacy = private)
                  <input type="datetime-local" value={publishAt} onChange={(e) => setPublishAt(e.target.value)} />
                </label>
              </>
            )}

            {selectedChannel?.platform === 'instagram' && (
              <div className="checklist">
                <b>Instagram Reel Default Bucket Checklist</b>
                {(settings.storage?.items || []).map((item) => (
                  <div className="checklist-item" key={item.key}>
                    <span>{item.label || item.key}</span>
                    <span className={`meta-chip ${item.configured ? 'ok' : 'warn'}`}>
                      {item.configured ? 'Ready' : 'Optional / Missing'}
                    </span>
                  </div>
                ))}
                {selectedDraft && (
                  <div className="checklist-item">
                    <span>Draft staged in default bucket ({settings.storage?.defaultBucket || 'default'})</span>
                    <span className={`meta-chip ${selectedDraft.staged_video_url ? 'ok' : 'warn'}`}>
                      {selectedDraft.staged_video_url ? 'Staged' : 'Auto-stages on live publish'}
                    </span>
                  </div>
                )}
              </div>
            )}

            {selectedDraft && selectedChannel && (
              <div className="checklist">
                <b>Upload Pre-Flight Checklist</b>
                <div className="checklist-item">
                  <span>1. Rendered MP4 Video</span>
                  {draftHasMp4 ? (
                    <span className="meta-chip ok">
                      {selectedDraft.rendered_url ? 'Rendered Ready' : 'Cloud Bucket Ready'}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      onClick={() =>
                        act(
                          () =>
                            api(`/content/${selectedDraft.id}/render`, {
                              method: 'POST',
                              body: JSON.stringify({ async: true }),
                            }),
                          'Video render queued',
                        )
                      }
                    >
                      Queue Render MP4
                    </button>
                  )}
                </div>

                <div className="checklist-item">
                  <span>2. Draft Review Approval</span>
                  {selectedDraft.approval_status === 'approved' ? (
                    <span className="meta-chip ok">Approved</span>
                  ) : (
                    <button
                      type="button"
                      className="button primary"
                      disabled={busy}
                      onClick={() =>
                        act(
                          () =>
                            api(`/content/${selectedDraft.id}/approve`, {
                              method: 'POST',
                              body: JSON.stringify({ approval_status: 'approved' }),
                            }),
                          'Draft approved for upload',
                        )
                      }
                    >
                      <CheckCircle2 size={13} /> Approve Draft Now
                    </button>
                  )}
                </div>

                <div className="checklist-item">
                  <span>3. {selectedChannel.platform === 'youtube' ? 'YouTube' : 'Instagram'} OAuth</span>
                  {selectedChannel.connected &&
                  ((selectedChannel.platform === 'youtube' && ytHasUploadScope) ||
                    (selectedChannel.platform === 'instagram' && igHasPublishScope)) ? (
                    <span className="meta-chip ok">Connected ({selectedChannel.account_label || 'OAuth'})</span>
                  ) : (
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => onNavigatePage?.('Channel Manager')}
                    >
                      {selectedChannel.connected ? 'Reconnect OAuth Scopes' : 'Connect in Channel Manager'}
                    </button>
                  )}
                </div>

                <div className="checklist-item">
                  <span>4. Upload Mode</span>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span className={`meta-chip ${settings.simulation_mode ? 'warn' : 'ok'}`}>
                      {settings.simulation_mode ? 'Simulation ON (Test Only)' : 'Live Upload Mode'}
                    </span>
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy}
                      onClick={() =>
                        act(
                          () =>
                            api('/settings', {
                              method: 'PATCH',
                              body: JSON.stringify({ simulation_mode: !settings.simulation_mode }),
                            }),
                          settings.simulation_mode ? 'Live upload mode enabled' : 'Simulation mode enabled',
                        )
                      }
                    >
                      {settings.simulation_mode ? 'Switch to Live Upload' : 'Switch to Simulation'}
                    </button>
                  </div>
                </div>
              </div>
            )}

            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
              <input type="checkbox" checked={confirmLive} onChange={(e) => setConfirmLive(e.target.checked)} />
              <span>I confirm publishing this approved video asset with captions/subtitles to the connected platform.</span>
            </label>

            {publishError && (
              <div className="error-banner" style={{ margin: 0 }}>
                <AlertTriangle size={15} />
                <span>{publishError}</span>
              </div>
            )}
            {publishNotice && (
              <div className="toast" style={{ margin: 0 }}>
                {publishNotice}
              </div>
            )}

            {selectedDraft && selectedChannel && (
              <button
                type="button"
                className="button primary"
                disabled={busy}
                onClick={handlePublishSubmit}
              >
                <Send size={14} />{' '}
                {settings.simulation_mode
                  ? `Test ${selectedChannel.platform} Publish (Simulation)`
                  : `Publish Live to ${selectedChannel.platform}`}
              </button>
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Persistent Queue &amp; Batch Scheduling</h2>
              <p>
                Worker: {dashboard?.scheduler_paused ? 'Paused' : 'Active'} · Automation:{' '}
                <b>{settings.automation_enabled ? 'ON' : 'OFF'}</b> · Simulation:{' '}
                <b>{settings.simulation_mode ? 'ON' : 'OFF'}</b>
              </p>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                className="button secondary"
                onClick={() => act(() => api('/scheduler/pause', { method: 'POST' }), 'Scheduler paused')}
              >
                <Pause size={14} /> Pause
              </button>
              <button
                className="button primary"
                onClick={() => act(() => api('/scheduler/resume', { method: 'POST' }), 'Scheduler resumed')}
              >
                <Play size={14} /> Resume
              </button>
              <button
                className="delete-link"
                disabled={busy || jobs.filter((j) => ['pending', 'running', 'scheduled'].includes(j.status)).length === 0}
                onClick={() =>
                  act(
                    () => api('/jobs/cancel-bulk', { method: 'POST', body: JSON.stringify({}) }),
                    'Canceled all queued & scheduled jobs',
                  )
                }
              >
                <XCircle size={14} /> Cancel Upcoming Queue
              </button>
            </div>
          </div>
          <div className="checklist" style={{ marginTop: 10, marginBottom: 10 }}>
            <b>Batch Review &amp; Automated Publishing ({drafts.filter((d) => d.rendered_url && d.approval_status === 'pending_review').length} rendered awaiting review)</b>
            <p className="muted" style={{ fontSize: 11, margin: 0 }}>
              Automated publishing only runs for explicitly approved &amp; rendered drafts when Simulation Mode is OFF and Automation is ON in Settings.
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
              <button
                className="button secondary"
                disabled={busy || drafts.filter((d) => d.status !== 'queued' && d.script).length === 0}
                onClick={() =>
                  act(
                    () =>
                      api('/content/approve-and-schedule', {
                        method: 'POST',
                        body: JSON.stringify({ schedule_live: false }),
                      }),
                    'Ready drafts approved',
                  )
                }
              >
                <CheckCircle2 size={14} /> Approve Ready Drafts
              </button>
              <button
                className="button primary"
                disabled={busy || !confirmLive || drafts.filter((d) => d.rendered_url).length === 0}
                title={!confirmLive ? 'Check the confirmation box on the left first' : ''}
                onClick={() =>
                  act(
                    () =>
                      api('/content/approve-and-schedule', {
                        method: 'POST',
                        body: JSON.stringify({ schedule_live: true, confirm_schedule: confirmLive }),
                      }),
                    'Approved & queued for scheduled publishing window',
                  )
                }
              >
                <Send size={14} /> Approve &amp; Schedule Batch
              </button>
            </div>
          </div>
          {jobs.length ? (
            jobs.map((j) => (
              <div className="job-row" key={j.id} style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <b>
                    #{j.id} · {j.job_type} ({j.stage}) — {j.progress}%
                  </b>
                  <span className={`job-status ${j.status}`}>{j.status}</span>
                </div>
                {j.error && <small style={{ color: '#ff9da3' }}>{j.error}</small>}
                {j.logs?.length > 0 && <small>{j.logs[j.logs.length - 1]}</small>}
                <div className="draft-actions">
                  {['failed', 'canceled'].includes(j.status) && (
                    <button
                      className="button secondary"
                      onClick={() => act(() => api(`/jobs/${j.id}/retry`, { method: 'POST' }), 'Job requeued')}
                    >
                      Retry
                    </button>
                  )}
                  {['pending', 'running', 'scheduled'].includes(j.status) && (
                    <button
                      className="delete-link"
                      onClick={() => act(() => api(`/jobs/${j.id}/cancel`, { method: 'POST' }), 'Job canceled')}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            ))
          ) : (
            <p className="muted" style={{ marginTop: 12 }}>No jobs in queue.</p>
          )}
        </section>
      </div>

      <section className="panel" style={{ marginTop: 14 }}>
        <div className="panel-header">
          <div>
            <h2>Confirmed Platform Publications ({published.length})</h2>
            <p>Only real API-confirmed YouTube & Instagram uploads appear here.</p>
          </div>
        </div>
        {published.length ? (
          published.map((p) => (
            <div className="job-row" key={p.id}>
              <div>
                <b>
                  {p.platform.toUpperCase()} · {p.platform_post_id} ({p.privacy_status})
                </b>
                <small>{new Date(p.published_at).toLocaleString()}</small>
              </div>
              {p.platform_url && (
                <a className="source-link" href={p.platform_url} target="_blank" rel="noreferrer">
                  View on {p.platform} <ArrowUpRight size={12} />
                </a>
              )}
            </div>
          ))
        ) : (
          <p className="muted" style={{ marginTop: 10 }}>No live uploads recorded yet.</p>
        )}
      </section>
    </>
  );
}

function AnalyticsPage({ channels }) {
  const [selectedId, setSelectedId] = useState('');
  const [days, setDays] = useState(28);
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (channels.length && !selectedId) setSelectedId(String(channels[0].id));
  }, [channels, selectedId]);

  async function fetchReport() {
    if (!selectedId) return;
    setLoading(true);
    try {
      const data = await api(`/analytics/${selectedId}?days=${days}`);
      setReport(data);
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-header" style={{ flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h2>Official Platform Analytics</h2>
          <p>Displays verified YouTube Data/Analytics or Meta Instagram Graph API metrics with timestamps and exact permission messages.</p>
        </div>
        <div className="trend-controls">
          <select value={selectedId} onChange={(e) => setSelectedId(e.target.value)}>
            <option value="">Choose channel</option>
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.platform})
              </option>
            ))}
          </select>
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>Last 7 days</option>
            <option value={28}>Last 28 days</option>
            <option value={90}>Last 90 days</option>
          </select>
          <button className="button primary" disabled={!selectedId || loading} onClick={fetchReport}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> Fetch Real Metrics
          </button>
        </div>
      </div>

      {report ? (
        <div style={{ marginTop: 14 }}>
          <div className="meta-chips">
            <span className="meta-chip">Source: {report.metric_source}</span>
            <span className="meta-chip">Range: {report.time_range}</span>
            <span className="meta-chip">Updated: {new Date(report.fetched_at).toLocaleString()}</span>
          </div>
          {report.unavailable_reason && (
            <div className="callout" style={{ marginTop: 10 }}>
              <AlertTriangle size={15} />
              <span>{report.unavailable_reason}</span>
            </div>
          )}
          {report.metrics && (
            <div className="analytics-grid">
              {Object.entries(report.metrics).map(([k, v]) => (
                <div className="analytics-tile" key={k}>
                  <small>{k.replaceAll('_', ' ')}</small>
                  <b>{v ?? 'Unavailable'}</b>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <Empty icon={BarChart3} title="No analytics loaded" body="Select a connected channel and click Fetch Real Metrics." />
      )}
    </section>
  );
}

function ProfilePage({ firebaseUser, verifiedMe, onRefreshAuth, onLogout, act, syncStateRef }) {
  const [confirmText, setConfirmText] = useState('');
  const [delError, setDelError] = useState('');
  const emailVerified = Boolean(verifiedMe?.email_verified ?? firebaseUser?.emailVerified);

  async function handleDeleteAccount() {
    setDelError('');
    try {
      await purgeUserWorkspaceFromFirestore(firebaseUser?.uid);
      if (syncStateRef?.current) {
        syncStateRef.current.knownDocs.clear();
        syncStateRef.current.hashes.clear();
      }
      await api('/account', {
        method: 'DELETE',
        body: JSON.stringify({ confirm: confirmText }),
      });
      await deleteCurrentFirebaseAccount();
      await onLogout();
    } catch (err) {
      setDelError(mapFirebaseAuthError(err));
    }
  }

  return (
    <div className="two-col">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Firebase Account Profile</h2>
            <p>Verified server-side from your Firebase ID token via /api/auth/me</p>
          </div>
        </div>
        <div className="checklist" style={{ marginTop: 14 }}>
          <div className="checklist-item">
            <span>Firebase UID</span>
            <code>{verifiedMe?.uid || firebaseUser.uid}</code>
          </div>
          <div className="checklist-item">
            <span>Email</span>
            <b>{verifiedMe?.email || firebaseUser.email}</b>
          </div>
          <div className="checklist-item">
            <span>Verification Status</span>
            <span className={`role-tag ${emailVerified ? 'verified' : 'unverified'}`}>
              {emailVerified ? 'Verified' : 'Unverified'}
            </span>
          </div>
        </div>
        <div className="draft-actions">
          {!emailVerified && (
            <button
              className="button secondary"
              onClick={() => act(() => resendVerificationEmail(), 'Verification email sent')}
            >
              Resend Verification Email
            </button>
          )}
          <button
            className="button secondary"
            onClick={async () => {
              await reloadFirebaseUser();
              await onRefreshAuth();
            }}
          >
            Refresh Verification Status
          </button>
          <button className="button primary" onClick={onLogout}>
            <LogOut size={14} /> Sign Out
          </button>
        </div>
      </section>

      <section className="panel danger-zone">
        <div className="panel-header">
          <div>
            <h2>Delete Studio Account</h2>
            <p>Revokes platform OAuth tokens, deletes all SQLite records/media owned by your UID, and deletes your Firebase Auth user.</p>
          </div>
        </div>
        {delError && (
          <div className="error-banner" style={{ marginTop: 10 }}>
            <AlertTriangle size={14} />
            <span>{delError}</span>
          </div>
        )}
        <div className="auth-form" style={{ marginTop: 12 }}>
          <label className="auth-field">
            Type DELETE MY ACCOUNT to confirm
            <input
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder="DELETE MY ACCOUNT"
            />
          </label>
          <button
            className="danger-btn"
            disabled={confirmText !== 'DELETE MY ACCOUNT'}
            onClick={handleDeleteAccount}
          >
            Permanently Delete My Account & Data
          </button>
        </div>
      </section>
    </div>
  );
}

function AiChannelAgentManager({ channels, agentRuns, settings, act, busy, onNavigatePage }) {
  const [selectedChannelId, setSelectedChannelId] = useState('');
  const [agentEnabled, setAgentEnabled] = useState(false);
  const [agentAutoApprove, setAgentAutoApprove] = useState(false);
  const [agentGoal, setAgentGoal] = useState('');
  const [runGoal, setRunGoal] = useState('');
  const [allowAutoApproveRun, setAllowAutoApproveRun] = useState(false);
  const [lastRun, setLastRun] = useState(null);

  useEffect(() => {
    if (channels.length && !selectedChannelId) {
      setSelectedChannelId(String(channels[0].id));
    }
  }, [channels, selectedChannelId]);

  const selectedChannel = channels.find((c) => String(c.id) === selectedChannelId) || null;

  useEffect(() => {
    if (!selectedChannel) return;
    setAgentEnabled(Boolean(selectedChannel.agent_enabled));
    setAgentAutoApprove(Boolean(selectedChannel.agent_auto_approve));
    setAgentGoal(selectedChannel.agent_goal || '');
    setAllowAutoApproveRun(Boolean(selectedChannel.agent_auto_approve));
  }, [
    selectedChannel?.id,
    selectedChannel?.agent_enabled,
    selectedChannel?.agent_auto_approve,
    selectedChannel?.agent_goal,
  ]);

  async function savePolicy(e) {
    e.preventDefault();
    if (!selectedChannelId) return;
    await act(
      () =>
        api(`/channels/${selectedChannelId}/agent-policy`, {
          method: 'PATCH',
          body: JSON.stringify({
            agent_enabled: agentEnabled,
            agent_auto_approve: agentAutoApprove,
            agent_goal: agentGoal.trim(),
          }),
        }),
      'AI Channel Agent policy saved',
    );
  }

  async function runAgentNow(e) {
    e.preventDefault();
    if (!selectedChannelId) return;
    const res = await act(async () => {
      const result = await api('/agent/run', {
        method: 'POST',
        body: JSON.stringify({
          channel_id: Number(selectedChannelId),
          goal: runGoal.trim() || agentGoal.trim() || undefined,
          allow_auto_approve: allowAutoApproveRun,
        }),
      });
      setLastRun(result);
      return result;
    }, 'AI Channel Agent run completed');
    if (res?.run_id) {
      setRunGoal('');
    }
  }

  const visibleRuns = useMemo(() => {
    if (!selectedChannelId) return agentRuns;
    const matching = agentRuns.filter((r) => String(r.channel_id) === selectedChannelId);
    return matching.length > 0 ? matching : agentRuns;
  }, [agentRuns, selectedChannelId]);

  return (
    <>
      <section className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-header" style={{ flexWrap: 'wrap', gap: 12 }}>
          <div>
            <h2>Autonomous AI Channel Manager (Free-Tier Agent)</h2>
            <p>
              Uses free-tier Gemini 4-Hydrogen reasoning + Search grounding + tool calling (or local Ollama fallback) to audit channels, discover trending topics, tune strategy, draft voiceover scripts, and queue synchronous visual MP4 renders.
            </p>
          </div>
          <div style={{ minWidth: 220 }}>
            <select value={selectedChannelId} onChange={(e) => setSelectedChannelId(e.target.value)} style={{ width: '100%' }}>
              <option value="">Select channel to manage</option>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {c.platform}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="meta-chips" style={{ marginTop: 10 }}>
          <span className={`meta-chip ${settings.gemini_configured ? 'ok' : 'warn'}`}>
            Agent Brain: {settings.gemini_configured ? 'Gemini 4-Hydrogen (Free Tier)' : `Ollama (${settings.ollama_model || 'fallback'})`}
          </span>
          <span className={`meta-chip ${settings.tts_provider === 'gemini' ? 'ok' : 'warn'}`}>
            Voiceover: {settings.tts_provider === 'gemini' ? `Gemini 3.8 Flash-Lite TTS (${settings.tts_voice || 'Kore'})` : 'TTS Disabled'}
          </span>
          <span className="meta-chip ok">Visuals: Synced Scene Photos + Vector Cards (1080×1920)</span>
          <span className={`meta-chip ${settings.automation_enabled ? 'ok' : 'warn'}`}>
            Background Auto-Pilot: {settings.automation_enabled ? 'ON' : 'OFF (enable in Settings)'}
          </span>
        </div>
      </section>

      {!channels.length ? (
        <section className="panel">
          <Empty
            icon={Bot}
            title="Create a channel first"
            body="Set up at least one YouTube or Instagram channel in Channel Manager before launching the AI Channel Agent."
            action={() => onNavigatePage('Channel Manager')}
          />
        </section>
      ) : (
        <div className="two-col">
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Channel Autonomy Policy</h2>
                <p>Configure autonomous maintenance cadence and approval boundaries for {selectedChannel?.name}.</p>
              </div>
            </div>
            <form className="checklist" style={{ marginTop: 12 }} onSubmit={savePolicy}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                <input type="checkbox" checked={agentEnabled} onChange={(e) => setAgentEnabled(e.target.checked)} />
                <span>Enable autonomous background agent when pipeline has &lt; 3 ready videos</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                <input type="checkbox" checked={agentAutoApprove} onChange={(e) => setAgentAutoApprove(e.target.checked)} />
                <span>Allow agent to auto-approve rendered drafts that cite verified research sources</span>
              </label>
              <label>
                Persistent Channel Goal / Strategy Focus
                <input
                  value={agentGoal}
                  maxLength={400}
                  onChange={(e) => setAgentGoal(e.target.value)}
                  placeholder="e.g. Research daily trending tech breakthroughs and keep 3 days of voiceover Shorts ready"
                />
              </label>
              <button type="submit" className="button secondary" disabled={busy || !selectedChannelId}>
                <ShieldCheck size={14} /> Save Channel Agent Policy
              </button>
            </form>

            <form className="checklist" style={{ marginTop: 14 }} onSubmit={runAgentNow}>
              <b>Run AI Channel Agent Now</b>
              <label>
                Custom Mission for This Run (Optional)
                <input
                  value={runGoal}
                  maxLength={400}
                  onChange={(e) => setRunGoal(e.target.value)}
                  placeholder="e.g. Find 2 high-retention stories today, draft voiceover scripts, and queue MP4 renders"
                />
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
                <input
                  type="checkbox"
                  checked={allowAutoApproveRun}
                  onChange={(e) => setAllowAutoApproveRun(e.target.checked)}
                />
                <span>Allow auto-approval of verified drafts generated during this run</span>
              </label>
              <button type="submit" className="button primary wide" disabled={busy || !selectedChannelId}>
                <Bot size={15} /> {busy ? 'Agent Reasoning & Executing…' : 'Launch Free-Tier AI Channel Agent'}
              </button>
            </form>

            {lastRun && (
              <div className="draft-detail-box" style={{ marginTop: 14 }}>
                <div>
                  <h4>
                    Latest Run #{lastRun.run_id} · {lastRun.provider}:{lastRun.model} ({lastRun.status})
                  </h4>
                  <p style={{ margin: '6px 0' }}>{lastRun.summary}</p>
                </div>
                {lastRun.actions?.length > 0 && (
                  <div>
                    <h4>Actions Taken</h4>
                    <ul>
                      {lastRun.actions.map((a, idx) => (
                        <li key={idx}>{a}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="draft-actions">
                  <button type="button" className="button secondary" onClick={() => onNavigatePage('Content & Media')}>
                    <Clapperboard size={13} /> Inspect Drafts &amp; Videos
                  </button>
                  <button type="button" className="button primary" onClick={() => onNavigatePage('Publishing & Queue')}>
                    <Send size={13} /> Open Render Queue
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Agent Execution History ({visibleRuns.length})</h2>
                <p>Tool calls, research lookups, strategy updates, and render jobs dispatched by the agent.</p>
              </div>
            </div>
            {visibleRuns.length ? (
              visibleRuns.map((run) => (
                <div className="job-row" key={run.id} style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <b>
                      #{run.id} · {run.channel_name || `Channel #${run.channel_id}`} ({run.trigger_type})
                    </b>
                    <span className={`job-status ${run.status === 'completed' ? 'ready' : run.status === 'failed' ? 'failed' : 'running'}`}>
                      {run.status}
                    </span>
                  </div>
                  <small style={{ color: '#9ea4b8' }}>
                    {run.provider}:{run.model} · {new Date(run.created_at).toLocaleString()}
                  </small>
                  {run.summary && <div style={{ fontSize: 12, lineHeight: 1.45 }}>{run.summary}</div>}
                  {run.error && <small style={{ color: '#ff9da3' }}>{run.error}</small>}
                  {run.actions?.length > 0 && (
                    <div className="meta-chips">
                      {run.actions.map((actItem, idx) => (
                        <span className="meta-chip ok" key={idx}>
                          {actItem}
                        </span>
                      ))}
                    </div>
                  )}
                  {run.steps?.length > 0 && (
                    <details style={{ fontSize: 11, color: '#9ea4b8' }}>
                      <summary style={{ cursor: 'pointer' }}>{run.steps.length} agent tool step(s)</summary>
                      <ul style={{ margin: '6px 0 0 16px' }}>
                        {run.steps.map((s, idx) => (
                          <li key={idx}>
                            <code>{s.tool}</code> — {s.resultSummary || s.resultPreview}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              ))
            ) : (
              <Empty
                icon={Bot}
                title="No agent runs yet"
                body="Click Launch Free-Tier AI Channel Agent to let the agent audit, research trends, write voice+visual scripts, and queue renders."
              />
            )}
          </section>
        </div>
      )}
    </>
  );
}

function SettingsPage({ settings, act, busy }) {
  const [confirmAuto, setConfirmAuto] = useState(false);
  const [llmProvider, setLlmProvider] = useState(settings.llm_provider || 'gemini');
  const [ollamaUrl, setOllamaUrl] = useState(settings.ollama_url || '');
  const [ollamaModel, setOllamaModel] = useState(settings.ollama_model || '');
  const [ollamaModels, setOllamaModels] = useState([]);
  const [ollamaStatusMsg, setOllamaStatusMsg] = useState('');
  const [ollamaStatusErr, setOllamaStatusErr] = useState('');

  useEffect(() => {
    setLlmProvider(settings.llm_provider || 'gemini');
    setOllamaUrl(settings.ollama_url || '');
    setOllamaModel(settings.ollama_model || '');
  }, [settings.llm_provider, settings.ollama_url, settings.ollama_model]);

  async function saveAndTestOllama(e) {
    e.preventDefault();
    setOllamaStatusMsg('');
    setOllamaStatusErr('');
    await act(async () => {
      await api('/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          llm_provider: llmProvider,
          ollama_url: ollamaUrl.trim(),
          ollama_model: ollamaModel.trim(),
        }),
      });
      if (ollamaUrl.trim()) {
        try {
          const res = await api('/ai/models?provider=ollama');
          const list = res.models || [];
          setOllamaModels(list);
          if (list.length > 0 && !ollamaModel.trim()) {
            setOllamaModel(list[0].id);
            await api('/settings', {
              method: 'PATCH',
              body: JSON.stringify({ ollama_model: list[0].id }),
            });
          }
          setOllamaStatusMsg(
            list.length
              ? `Connected to Ollama! Found ${list.length} model(s): ${list.map((m) => m.id).join(', ')}`
              : 'Connected to Ollama, but no models are pulled yet. Run: ollama pull llama3.2',
          );
        } catch (err) {
          setOllamaModels([]);
          setOllamaStatusErr(err.message);
        }
      }
    }, 'AI & Ollama settings saved');
  }

  return (
    <div className="two-col">
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Safety & Automation Controls</h2>
            <p>All secrets stay server-side in environment variables / AI Studio Secrets.</p>
          </div>
        </div>
        <div className="checklist" style={{ marginTop: 14 }}>
          <div className="checklist-item">
            <span>All-Free Mode (Free-Tier Gemini Models & Default Bucket Only)</span>
            <button
              className="button secondary"
              disabled={busy}
              onClick={() =>
                act(
                  () => api('/settings', { method: 'PATCH', body: JSON.stringify({ free_tier_only: !settings.free_tier_only }) }),
                  `All-Free Mode ${!settings.free_tier_only ? 'enabled' : 'disabled'}`,
                )
              }
            >
              {settings.free_tier_only ? 'All-Free Active (Default)' : 'Paid Models Allowed'}
            </button>
          </div>
          <div className="checklist-item">
            <span>Free Narration Voiceover (Gemini 3.8 Flash-Lite TTS)</span>
            <select
              value={settings.tts_provider || 'gemini'}
              disabled={busy}
              onChange={(e) =>
                act(
                  () => api('/settings', { method: 'PATCH', body: JSON.stringify({ tts_provider: e.target.value }) }),
                  `Narration provider set to ${e.target.value}`,
                )
              }
            >
              <option value="gemini">Gemini 3.8 Flash-Lite TTS (Free Tier · Default)</option>
              <option value="none">Disabled (Video Audio Only)</option>
            </select>
          </div>
          <div className="checklist-item">
            <span>Voiceover Speaker Voice</span>
            <select
              value={settings.tts_voice || 'Kore'}
              disabled={busy || settings.tts_provider === 'none'}
              onChange={(e) =>
                act(
                  () => api('/settings', { method: 'PATCH', body: JSON.stringify({ tts_voice: e.target.value }) }),
                  `Voiceover speaker set to ${e.target.value}`,
                )
              }
            >
              {['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'].map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </div>
          <div className="checklist-item">
            <span>Simulation Mode (blocks live YouTube/Meta uploads)</span>
            <button
              className="button secondary"
              disabled={busy}
              onClick={() =>
                act(
                  () => api('/settings', { method: 'PATCH', body: JSON.stringify({ simulation_mode: !settings.simulation_mode }) }),
                  `Simulation mode ${!settings.simulation_mode ? 'enabled' : 'disabled'}`,
                )
              }
            >
              {settings.simulation_mode ? 'Enabled (Click to Disable)' : 'Disabled (Click to Enable)'}
            </button>
          </div>
          <div className="checklist-item">
            <span>Scheduled Automation (requires approval + non-simulation)</span>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {!settings.automation_enabled && (
                <label style={{ fontSize: 10, display: 'flex', gap: 4, alignItems: 'center' }}>
                  <input type="checkbox" checked={confirmAuto} onChange={(e) => setConfirmAuto(e.target.checked)} />
                  Confirm
                </label>
              )}
              <button
                className="button secondary"
                disabled={busy || (!settings.automation_enabled && !confirmAuto)}
                onClick={() =>
                  act(
                    () =>
                      api('/settings', {
                        method: 'PATCH',
                        body: JSON.stringify({
                          automation_enabled: !settings.automation_enabled,
                          confirm_automation: confirmAuto,
                        }),
                      }),
                    `Automation ${!settings.automation_enabled ? 'enabled' : 'paused'}`,
                  )
                }
              >
                {settings.automation_enabled ? 'Enabled (Turn Off)' : 'Off (Enable)'}
              </button>
            </div>
          </div>
        </div>

        <form className="checklist" style={{ marginTop: 14 }} onSubmit={saveAndTestOllama}>
          <b>AI Provider &amp; Ollama Connection (Saved per Account)</b>
          <div className="two-col">
            <label>
              Default AI Provider
              <select value={llmProvider} onChange={(e) => setLlmProvider(e.target.value)}>
                <option value="gemini">Google Gemini SDK</option>
                <option value="ollama">Local Ollama / Tunnel</option>
              </select>
            </label>
            <label>
              Default Ollama Model
              {ollamaModels.length > 0 ? (
                <select value={ollamaModel} onChange={(e) => setOllamaModel(e.target.value)}>
                  {ollamaModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  value={ollamaModel}
                  onChange={(e) => setOllamaModel(e.target.value)}
                  placeholder="e.g. llama3.2 or qwen2.5:7b"
                />
              )}
            </label>
          </div>
          <label>
            Ollama Endpoint / Cloudflare Tunnel URL
            <input
              value={ollamaUrl}
              onChange={(e) => setOllamaUrl(e.target.value)}
              placeholder="https://your-tunnel.trycloudflare.com or http://127.0.0.1:11434"
            />
          </label>
          <small className="muted">
            For Cloudflare Quick Tunnel on Windows, launch with:{' '}
            <code>cloudflared tunnel --url http://localhost:11434 --http-host-header="localhost:11434"</code>
          </small>
          {ollamaStatusMsg && <div className="meta-chip ok">{ollamaStatusMsg}</div>}
          {ollamaStatusErr && (
            <div className="error-banner">
              <AlertTriangle size={14} />
              <span>{ollamaStatusErr}</span>
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            <button type="submit" className="button primary" disabled={busy}>
              <RefreshCw size={14} /> Save &amp; Test Ollama
            </button>
          </div>
        </form>

        <div className="checklist">
          <b>Server Configuration Status</b>
          <div className="checklist-item">
            <span>Firebase Auth & Spark Free Tier</span>
            <span className={`meta-chip ${settings.firebase_configured ? 'ok' : 'err'}`}>
              {settings.firebase_configured ? 'Configured' : 'Missing'}
            </span>
          </div>
          <div className="checklist-item">
            <span>Gemini API (GEMINI_API_KEY / GEMINI_MODEL)</span>
            <span className={`meta-chip ${settings.gemini_configured ? 'ok' : 'warn'}`}>
              {settings.gemini_configured ? settings.gemini_model || 'Key set · choose free model' : 'Not set'}
            </span>
          </div>
          <div className="checklist-item">
            <span>Ollama (100% Free Local LLM)</span>
            <span className={`meta-chip ${settings.ollama_configured ? 'ok' : 'warn'}`}>
              {settings.ollama_configured
                ? `${settings.ollama_model || 'Model pending'} · ${settings.ollama_url}`
                : 'Not set'}
            </span>
          </div>
          <div className="checklist-item">
            <span>YouTube OAuth (GOOGLE_CLIENT_ID/SECRET)</span>
            <span className={`meta-chip ${settings.google_oauth_configured ? 'ok' : 'warn'}`}>
              {settings.google_oauth_configured ? 'Configured' : 'Missing'}
            </span>
          </div>
          <div className="checklist-item">
            <span>Active YouTube Redirect URI</span>
            <code>{settings.youtube_redirect_uri || `${window.location.origin}/api/oauth/youtube/callback`}</code>
          </div>
          <div className="checklist-item">
            <span>Meta OAuth (META_APP_ID/SECRET)</span>
            <span className={`meta-chip ${settings.meta_oauth_configured ? 'ok' : 'warn'}`}>
              {settings.meta_oauth_configured ? 'Configured' : 'Missing'}
            </span>
          </div>
          <div className="checklist-item">
            <span>Active Instagram Redirect URI</span>
            <code>{settings.meta_redirect_uri || `${window.location.origin}/api/oauth/instagram/callback`}</code>
          </div>
          <div className="checklist-item">
            <span>Default Media Bucket ({settings.storage?.provider || 'firebase_default'})</span>
            <span className={`meta-chip ${settings.storage?.ready ? 'ok' : 'warn'}`}>
              {settings.storage?.ready ? settings.storage?.defaultBucket || 'Ready' : 'Not configured'}
            </span>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Database Backup & Recovery</h2>
            <p>SQLite persistence + encrypted OAuth tokens</p>
          </div>
        </div>
        <div className="draft-detail-box" style={{ marginTop: 14 }}>
          <div>
            <h4>Persistent Data Paths</h4>
            <ul>
              <li><code>data/studio.db</code> — SQLite database with forward schema migrations</li>
              <li><code>data/assets/&lt;uid&gt;/</code> — Per-user imported source video assets</li>
              <li><code>data/exports/&lt;uid&gt;/</code> — Per-user rendered 1080×1920 MP4 files</li>
              <li>Token encryption source: <code>{settings.app_secret_source}</code></li>
            </ul>
          </div>
          <div>
            <h4>Backup & Restore Procedure</h4>
            <ul>
              <li>Stop the studio server before copying files so SQLite WAL journals flush cleanly.</li>
              <li>Back up <code>data/studio.db</code>, <code>data/assets/</code>, <code>data/exports/</code>, and your <code>APP_SECRET</code> environment variable together.</li>
              <li>Never commit <code>.env</code>, <code>data/</code>, or service account files to Git.</li>
            </ul>
          </div>
        </div>
      </section>
    </div>
  );
}
