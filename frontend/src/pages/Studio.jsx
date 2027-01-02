import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  Bell,
  BookOpen,
  Bot,
  CheckCircle2,
  Clapperboard,
  Clock,
  Copy,
  Cpu,
  Download,
  Film,
  FlaskConical,
  HardDrive,
  Headphones,
  KeyRound,
  Layers,
  LayoutDashboard,
  LoaderCircle,
  LogOut,
  Mail,
  Menu,
  MessageSquare,
  Mic,
  Palette,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  UserCheck,
  UserPlus,
  Users,
  Video,
  Volume2,
  Wand2,
  X,
  XCircle,
} from 'lucide-react';
import {
  api,
  fetchAuthenticatedBlobUrl,
  fetchSignedMediaUrl,
  getCustomAuthToken,
  getFreshIdToken,
  setCustomAuthToken,
  setSessionExpiredHandler,
  streamApi,
} from '../lib/api';
import {
  auth,
  defaultStorageBucket,
  deleteChannelFromFirestore,
  deleteCurrentFirebaseAccount,
  deleteFromDefaultBucket,
  fetchWorkspaceFromFirestore,
  mapFirebaseAuthError,
  purgeUserCreationsFromFirestore,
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
import AdminConnectedAccounts from '../components/AdminConnectedAccounts';
import AutomationDashboard from '../components/AutomationDashboard';
import { ROUTING_MODE_OPTIONS, normalizeRoutingMode } from '../lib/routingMode';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const CONTENT_KINDS = [
  'Educational Explainer',
  'News Breakdown',
  'Top Tips / Listicle',
  'Myth vs Fact',
  'Storytelling',
  'Tutorial / How-To',
  'Product & Tool Spotlight',
];

const TTS_EFFECT_OPTIONS = [
  { id: 'studio', label: 'Studio Clear (EQ + Compressor)' },
  { id: 'warm_podcast', label: 'Warm Podcast (Rich Lows)' },
  { id: 'energetic_shorts', label: 'Energetic Shorts (Crisp Punch)' },
  { id: 'narrative', label: 'Narrative Calm (Balanced)' },
  { id: 'natural', label: 'Natural Raw (No EQ Filter)' },
];

const PRESENTER_MODE_OPTIONS = [
  { id: 'auto', label: 'Smart Mix (Photos + Character Explainer)' },
  { id: 'character_only', label: 'Animated Character Always' },
  { id: 'photo_first', label: 'Photos First (Character Fallback)' },
];

const DEFAULT_CHARACTER_DESIGN = {
  characterName: 'Alex',
  roleTitle: 'Explainer Host',
  avatarStyle: 'mentor',
  skinTone: '#f1c27d',
  hairColor: '#1e293b',
  hairStyle: 'short',
  outfitColor: '#1d4ed8',
  accentColor: '#38bdf8',
  bgColor: '#0f172a',
  accessories: 'glasses',
  expression: 'friendly',
  presenterMode: 'auto',
};

function checkPasswordRules(pw) {
  return {
    length: pw.length >= 8,
    upper: /[A-Z]/.test(pw),
    lower: /[a-z]/.test(pw),
    number: /[0-9]/.test(pw),
  };
}

function formatDurationClock(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds || 0));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatCountdownClock(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatLocalClockInTimezone(date, timeZone) {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'Asia/Kolkata',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 19).replace('T', ' ');
  }
}

const BASE_TIMEZONE_OPTIONS = [
  'Asia/Kolkata',
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Asia/Dubai',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
];

function buildTimezoneList(...extraZones) {
  const browserTz =
    typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'Asia/Kolkata';
  const merged = [...BASE_TIMEZONE_OPTIONS, browserTz, ...extraZones].filter(Boolean);
  return [...new Set(merged)];
}

const SCENE_EMOTION_OPTIONS = [
  { id: 'confident', label: 'Confident' },
  { id: 'excited', label: 'Excited' },
  { id: 'curious', label: 'Curious' },
  { id: 'serious', label: 'Serious' },
  { id: 'surprised', label: 'Surprised' },
  { id: 'warm', label: 'Warm' },
  { id: 'urgent', label: 'Urgent' },
];

const CHARACTER_ACTION_OPTIONS = [
  { id: 'explaining', label: 'Explaining Gesture' },
  { id: 'pointing_board', label: 'Pointing to Board' },
  { id: 'thinking', label: 'Thinking / Lightbulb' },
  { id: 'celebrating', label: 'Celebrating Hands Up' },
  { id: 'warning_hand', label: 'Caution / Stop Hand' },
  { id: 'presenting_data', label: 'Presenting Chart / Pointer' },
  { id: 'thumbs_up', label: 'Thumbs Up' },
];

function pickSupportedAudioMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c)) return c;
  }
  return '';
}

function speakWithBrowserTts(text, onComplete) {
  try {
    if (typeof window === 'undefined' || !window.speechSynthesis || !text) {
      onComplete?.();
      return;
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.rate = 1.02;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      onComplete?.();
    };
    utter.onend = finish;
    utter.onerror = finish;
    window.speechSynthesis.speak(utter);
  } catch {
    onComplete?.();
  }
}

function getFriendlyItemStatus(item) {
  if (item.status === 'published') return 'Published';
  if (item.status === 'canceled') return 'Canceled';
  if (item.rendered_url || item.staged_video_url) return `Ready to upload (${item.subtitle_style || 'Bold'} captions)`;
  if (item.job_type === 'render' && item.job_status === 'running') {
    return `Creating video & captions (${item.job_progress || 0}%)`;
  }
  if (item.job_type === 'render' && item.job_status === 'pending') {
    return item.job_error ? `Retrying video render (${item.job_progress || 0}%)` : 'Waiting to render video';
  }
  if (item.job_type === 'render' && item.job_status === 'failed') {
    return 'Video render failed';
  }
  if (!item.has_script) return 'Writing script & scenes';
  return 'Script ready for video';
}

function formatVideoTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function buildFallbackPreviewSegments(item) {
  const duration = Math.max(10, Number(item?.duration_seconds) || 35);
  const scenes = Array.isArray(item?.suggested_scenes) ? item.suggested_scenes : [];
  const topicClean = String(item?.topic || item?.title || 'Key Insight')
    .replace(/&#8217;|&#x2019;|&rsquo;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s*\((?:educational explainer|news breakdown|top tips|listicle|storytelling|product & tool spotlight)\)\s*$/i, '')
    .trim();

  if (scenes.length > 0) {
    const step = duration / scenes.length;
    return scenes.map((sc, idx) => {
      const text = String(sc.narration_line || sc.visual_cue || item?.hook || item?.title || topicClean).trim();
      const keyTerm = String(sc.key_term || sc.visual_motif || topicClean).trim();
      const explanation = String(sc.term_explanation || text).trim();
      const example = String(
        sc.relevant_example ||
          sc.visual_cue ||
          `Real-world takeaway: apply ${keyTerm.slice(0, 48)} directly for stronger results.`,
      ).trim();
      return {
        index: idx,
        start: idx * step,
        end: (idx + 1) * step,
        text,
        header_badge: sc.relevant_example ? 'KEY TERM & EXAMPLE' : 'CONCEPT BREAKDOWN',
        key_term: keyTerm,
        term_explanation: explanation,
        relevant_example: example,
        emotion: sc.emotion || 'confident',
        action: sc.action || 'explaining',
      };
    });
  }

  const lines = String(item?.script || item?.hook || item?.title || 'Automated video breakdown.')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const safeLines = lines.length > 0 ? lines : [topicClean || 'Automated video breakdown.'];
  const step = duration / safeLines.length;
  return safeLines.map((line, idx) => {
    const rest = safeLines[(idx + 1) % safeLines.length];
    return {
      index: idx,
      start: idx * step,
      end: (idx + 1) * step,
      text: line,
      header_badge: 'TERM & EXAMPLE',
      key_term: topicClean || item?.title || 'Key Insight',
      term_explanation: line,
      relevant_example:
        safeLines.length > 1 && rest !== line
          ? rest
          : `Real-world takeaway: apply this ${topicClean.slice(0, 48)} step directly to see faster results.`,
      emotion: 'confident',
      action: 'explaining',
    };
  });
}

function buildClientVttFromSegments(segments) {
  const fmt = (sec) => {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const secPart = Math.floor(s % 60);
    const ms = Math.floor((s - Math.floor(s)) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(secPart).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  };
  const blocks = (segments || []).map((seg) => `${fmt(seg.start)} --> ${fmt(seg.end)}\n${seg.text || ''}`);
  return `WEBVTT\n\n${blocks.join('\n\n')}\n`;
}

function StudioVideoPlayer({ item, src }) {
  const fallbackSegments = useMemo(() => buildFallbackPreviewSegments(item), [item]);
  const [segments, setSegments] = useState(fallbackSegments);
  const [vttBlobUrl, setVttBlobUrl] = useState('');
  const [currentTime, setCurrentTime] = useState(0);
  const [pinnedIdx, setPinnedIdx] = useState(null);
  const [showNativeTrack, setShowNativeTrack] = useState(
    String(item?.subtitle_style || '').trim().toLowerCase() === 'none',
  );
  const [resolvedSrc, setResolvedSrc] = useState(src);
  const [fallbackTried, setFallbackTried] = useState(false);
  const fallbackBlobRef = useRef('');
  const videoRef = useRef(null);
  const isLandscape = item?.aspect_ratio === '16:9' || item?.content_format === 'long_video';

  useEffect(() => {
    setResolvedSrc(src);
    setFallbackTried(false);
  }, [src]);

  useEffect(() => {
    return () => {
      if (fallbackBlobRef.current && fallbackBlobRef.current.startsWith('blob:')) {
        URL.revokeObjectURL(fallbackBlobRef.current);
        fallbackBlobRef.current = '';
      }
    };
  }, []);

  useEffect(() => {
    setSegments(fallbackSegments);
    setPinnedIdx(null);
    setCurrentTime(0);
  }, [fallbackSegments, item?.id]);

  useEffect(() => {
    let active = true;
    let localUrl = '';
    const assignVttUrl = (vttText) => {
      if (!active || !vttText) return;
      if (localUrl) URL.revokeObjectURL(localUrl);
      localUrl = URL.createObjectURL(new Blob([vttText], { type: 'text/vtt' }));
      setVttBlobUrl(localUrl);
    };

    assignVttUrl(buildClientVttFromSegments(fallbackSegments));

    if (item?.channel_id && item?.id) {
      api(`/exports/${item.channel_id}/${item.id}/subtitles?format=json`)
        .then((data) => {
          if (!active || !data) return;
          if (Array.isArray(data.segments) && data.segments.length > 0) {
            setSegments(data.segments);
          }
          if (typeof data.vtt === 'string' && data.vtt.trim()) {
            assignVttUrl(data.vtt);
          }
        })
        .catch(() => {
          // keep client fallback captions & teaching card
        });
    }

    return () => {
      active = false;
      if (localUrl) URL.revokeObjectURL(localUrl);
    };
  }, [item?.id, item?.channel_id, fallbackSegments]);

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !vid.textTracks || vid.textTracks.length === 0) return;
    try {
      vid.textTracks[0].mode = showNativeTrack ? 'showing' : 'hidden';
    } catch {
      // ignore browser track mode restrictions
    }
  }, [showNativeTrack, vttBlobUrl]);

  const syncedIdx = useMemo(() => {
    if (!segments.length) return 0;
    const found = segments.findIndex((s) => currentTime >= Number(s.start || 0) && currentTime <= Number(s.end || 0));
    return found >= 0 ? found : 0;
  }, [segments, currentTime]);

  const activeIdx = pinnedIdx !== null && pinnedIdx < segments.length ? pinnedIdx : syncedIdx;
  const activeSeg = segments[activeIdx] || segments[0] || {
    index: 0,
    start: 0,
    end: Number(item?.duration_seconds) || 35,
    text: item?.script || item?.hook || item?.title || 'Generated script caption',
    header_badge: 'KEY TERM & EXAMPLE',
    key_term: item?.title || item?.topic || 'Key Insight',
    term_explanation: item?.hook || item?.script || item?.title || '',
    relevant_example: item?.topic || item?.title || '',
    emotion: 'confident',
    action: 'explaining',
  };

  return (
    <div className="video-preview-wrap">
      <div className={`studio-player-shell${isLandscape ? ' landscape-layout' : ''}`}>
        <div className="studio-player-stage">
          <video
            ref={videoRef}
            className={`video-preview${isLandscape ? ' landscape' : ''}`}
            controls
            src={resolvedSrc}
            onError={async () => {
              if (fallbackTried) return;
              setFallbackTried(true);
              if (item?.rendered_url && resolvedSrc && !resolvedSrc.startsWith('blob:')) {
                try {
                  const blobUrl = await fetchAuthenticatedBlobUrl(item.rendered_url);
                  if (fallbackBlobRef.current) URL.revokeObjectURL(fallbackBlobRef.current);
                  fallbackBlobRef.current = blobUrl;
                  setResolvedSrc(blobUrl);
                  return;
                } catch {
                  // try staged url next
                }
              }
              if (item?.staged_video_url && resolvedSrc !== item.staged_video_url) {
                setResolvedSrc(item.staged_video_url);
              }
            }}
            onTimeUpdate={(e) => {
              setCurrentTime(e.currentTarget.currentTime || 0);
              if (pinnedIdx !== null) setPinnedIdx(null);
            }}
          >
            {vttBlobUrl && (
              <track kind="captions" label="Script Captions" srcLang="en" src={vttBlobUrl} default={showNativeTrack} />
            )}
          </video>

          <div className="studio-caption-bar" aria-live="polite">
            <div className="studio-caption-head">
              <span>
                Script Captions · {formatVideoTime(currentTime)}
              </span>
              <button
                type="button"
                className="studio-scene-pill"
                style={{ padding: '2px 7px', fontSize: 10 }}
                onClick={() => setShowNativeTrack((v) => !v)}
              >
                {showNativeTrack ? 'In-Video CC: ON' : 'In-Video CC: OFF'}
              </button>
            </div>
            <div className="studio-caption-text">{activeSeg.text || item?.hook || item?.title}</div>
          </div>
        </div>

        <div className="studio-reference-card">
          <div className="studio-reference-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="studio-reference-dot" />
              <span>
                {activeSeg.header_badge || 'KEY TERM & EXAMPLE'} · SCENE {String(activeIdx + 1).padStart(2, '0')} /{' '}
                {String(Math.max(1, segments.length)).padStart(2, '0')}
              </span>
            </div>
            <span className="studio-reference-pulse" />
          </div>

          <div className="studio-reference-body">
            <div className="studio-reference-term">{activeSeg.key_term}</div>
            {activeSeg.term_explanation && <div className="studio-reference-explain">{activeSeg.term_explanation}</div>}

            <div className="studio-relevant-example-box">
              <div className="studio-relevant-example-label">RELEVANT EXAMPLE</div>
              <div className="studio-relevant-example-text">{activeSeg.relevant_example}</div>
            </div>

            <div className="studio-reference-presenter">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                <span className="studio-reference-dot" />
                Presenter · {String(activeSeg.emotion || 'confident').replace(/\b\w/g, (c) => c.toUpperCase())} ·{' '}
                {String(activeSeg.action || 'explaining')
                  .replace(/_/g, ' ')
                  .replace(/\b\w/g, (c) => c.toUpperCase())}
              </span>
              <span>
                {formatVideoTime(activeSeg.start)}–{formatVideoTime(activeSeg.end)}
              </span>
            </div>

            {segments.length > 1 && (
              <div className="studio-scene-pills">
                {segments.map((s, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className={`studio-scene-pill${idx === activeIdx ? ' active' : ''}`}
                    onClick={() => {
                      setPinnedIdx(idx);
                      if (videoRef.current && Number.isFinite(Number(s.start))) {
                        videoRef.current.currentTime = Number(s.start) + 0.05;
                        setCurrentTime(Number(s.start) + 0.05);
                      }
                    }}
                  >
                    Scene {idx + 1}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: '' };
  }
  static getDerivedStateFromError(error) {
    return { hasError: true, message: error?.message || 'Unexpected workspace error' };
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
              Reload Studio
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
  const [customSession, setCustomSession] = useState(null);
  const [verifiedMe, setVerifiedMe] = useState(null);
  const [sessionInfo, setSessionInfo] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [sessionBanner, setSessionBanner] = useState('');

  async function verifySessionWithBackend() {
    const hasCustom = Boolean(getCustomAuthToken());
    if (!auth.currentUser && !hasCustom) {
      setVerifiedMe(null);
      setSessionInfo(null);
      return null;
    }
    try {
      const [me, sess] = await Promise.all([api('/auth/me'), api('/auth/session')]);
      setVerifiedMe(me);
      setSessionInfo(sess);
      setSessionBanner('');
      if (!hasCustom && auth.currentUser?.emailVerified) {
        await syncUserProfile(auth.currentUser).catch(() => {});
      }
      return sess;
    } catch (err) {
      setVerifiedMe(null);
      setSessionInfo(null);
      if (hasCustom) {
        setCustomAuthToken(null);
        setCustomSession(null);
      }
      setSessionBanner(err.message);
      return null;
    }
  }

  useEffect(() => {
    setSessionExpiredHandler((msg) => {
      setSessionBanner(msg);
      setVerifiedMe(null);
      setSessionInfo(null);
      setCustomAuthToken(null);
      setCustomSession(null);
    });
    const unsub = subscribeAuth(async (user) => {
      setFirebaseUser(user);
      if (user) {
        setCustomAuthToken(null);
        setCustomSession(null);
        await verifySessionWithBackend();
      } else if (!getCustomAuthToken()) {
        setVerifiedMe(null);
        setSessionInfo(null);
      }
      setAuthLoading(false);
    });
    return () => unsub();
  }, []);

  async function handleCustomSignedIn(loginResult) {
    setCustomAuthToken(loginResult.token);
    setCustomSession(loginResult.user);
    setSessionBanner('');
    await verifySessionWithBackend();
  }

  async function handleLogout() {
    setCustomAuthToken(null);
    setCustomSession(null);
    setVerifiedMe(null);
    setSessionInfo(null);
    setSessionBanner('');
    await signOutFirebase().catch(() => {});
  }

  if (authLoading) {
    return (
      <div className="auth-page">
        <div className="loading">
          <LoaderCircle className="spin" /> Checking your account…
        </div>
      </div>
    );
  }

  const activeUser = customSession
    ? {
        uid: customSession.uid,
        email: customSession.email,
        displayName: sessionInfo?.name || customSession.name || customSession.email,
        emailVerified: true,
        isAdmin: Boolean(sessionInfo?.is_admin ?? customSession.is_admin),
        role: sessionInfo?.role || customSession.role || 'user',
        authType: customSession.auth_type || 'client_password',
        company: sessionInfo?.company || customSession.company || '',
      }
    : firebaseUser
      ? {
          uid: firebaseUser.uid,
          email: firebaseUser.email,
          displayName: sessionInfo?.name || firebaseUser.displayName || firebaseUser.email,
          emailVerified: Boolean(verifiedMe?.email_verified ?? firebaseUser.emailVerified),
          isAdmin: Boolean(sessionInfo?.is_admin),
          role: sessionInfo?.role || 'user',
          authType: 'firebase',
          company: sessionInfo?.company || '',
        }
      : null;

  if (!activeUser) {
    return (
      <AuthScreen
        sessionBanner={sessionBanner}
        onSignedIn={verifySessionWithBackend}
        onCustomSignedIn={handleCustomSignedIn}
      />
    );
  }

  return (
    <StudioWorkspace
      key={`${activeUser.uid}:${activeUser.authType}`}
      firebaseUser={activeUser}
      verifiedMe={verifiedMe}
      sessionBanner={sessionBanner}
      onRefreshAuth={verifySessionWithBackend}
      onLogout={handleLogout}
    />
  );
}

function AuthScreen({ sessionBanner, onSignedIn, onCustomSignedIn }) {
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

  function switchMode(nextMode) {
    setMode(nextMode);
    setError('');
    setInfo('');
    setTouched({});
    setPassword('');
    setConfirmPassword('');
  }

  const errors = {};
  if (mode === 'signup' && name.trim().length < 2) {
    errors.name = 'Name must be at least 2 characters';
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
        setInfo('Account created! Please verify your email from your inbox.');
        await onSignedIn();
      } else if (mode === 'reset') {
        await sendPasswordReset(email);
        setInfo('Password reset link sent to your email.');
      } else {
        // 1. Check studio email/password login first if provisioned
        const clientRes = await fetch('/api/auth/client-login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: email.trim().toLowerCase(), password }),
        });
        if (clientRes.ok) {
          const data = await clientRes.json();
          await onCustomSignedIn(data);
          return;
        }
        if (clientRes.status === 403) {
          const errBody = await clientRes.json().catch(() => ({}));
          setError(errBody.detail || 'This account is currently disabled.');
          return;
        }
        // 2. Fall back to Firebase email/password login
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
          <div className="brand-mark">
            <Sparkles size={19} />
          </div>
          <div>
            <b>
              CONTENT<span>OS</span>
            </b>
            <small>Creator Campaign Studio</small>
          </div>
        </div>

        <div className="auth-tabs">
          <button
            type="button"
            className={`auth-tab ${mode === 'login' ? 'active' : ''}`}
            onClick={() => switchMode('login')}
          >
            Sign In
          </button>
          <button
            type="button"
            className={`auth-tab ${mode === 'signup' ? 'active' : ''}`}
            onClick={() => switchMode('signup')}
          >
            Sign Up
          </button>
          <button
            type="button"
            className={`auth-tab ${mode === 'reset' ? 'active' : ''}`}
            onClick={() => switchMode('reset')}
          >
            Reset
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
              Your name
              <input
                type="text"
                value={name}
                className={touched.name && errors.name ? 'invalid' : ''}
                onBlur={() => setTouched((t) => ({ ...t, name: true }))}
                onChange={(e) => setName(e.target.value)}
                placeholder="Your creator name"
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
            <div className="pw-rules">
              <span className={pwRules.length ? 'ok' : ''}>8+ characters</span>
              <span className={pwRules.upper ? 'ok' : ''}>1 uppercase (A-Z)</span>
              <span className={pwRules.lower ? 'ok' : ''}>1 lowercase (a-z)</span>
              <span className={pwRules.number ? 'ok' : ''}>1 number (0-9)</span>
            </div>
          )}

          {mode === 'signup' && (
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
            {mode === 'signup' ? 'Create Account' : mode === 'reset' ? 'Send Reset Link' : 'Sign In'}
          </button>
        </form>

        <div className="auth-divider">OR</div>
        <button type="button" className="google-btn" disabled={busy} onClick={handleGoogle}>
          <ShieldCheck size={16} color="#1d4ed8" />
          Continue with Google
        </button>

        <p className="auth-note">
          Sign in with email and password or Google to manage your channels, AI campaigns, and videos.
        </p>
      </div>
    </div>
  );
}

function StudioWorkspace({ firebaseUser, verifiedMe, sessionBanner, onRefreshAuth, onLogout }) {
  const [page, setPage] = useState('Campaigns');
  const [studioTab, setStudioTab] = useState('create'); // 'create' | 'review'
  const [channelsTab, setChannelsTab] = useState('channels'); // 'channels' | 'insights'
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [channels, setChannels] = useState([]);
  const [niches, setNiches] = useState([]);
  const [trends, setTrends] = useState([]);
  const [drafts, setDrafts] = useState([]);
  const [assets, setAssets] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [batches, setBatches] = useState([]);
  const [agentRuns, setAgentRuns] = useState([]);
  const [published, setPublished] = useState([]);
  const [dashboard, setDashboard] = useState(null);
  const [settings, setSettings] = useState({});
  const [trainingData, setTrainingData] = useState({
    active_training_profile_id: null,
    presets: [],
    profiles: [],
  });
  const [workersData, setWorkersData] = useState([]);
  const [templates, setTemplates] = useState([]);
  const [notificationsData, setNotificationsData] = useState({ unread_count: 0, notifications: [] });
  const [notifOpen, setNotifOpen] = useState(false);

  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const [preselectedTrend, setPreselectedTrend] = useState(null);
  const [focusedBatchId, setFocusedBatchId] = useState('');
  const [focusedDraftId, setFocusedDraftId] = useState('');
  const [aiShortcutPrompt, setAiShortcutPrompt] = useState('');

  const cloudHydratedUidRef = useRef('');
  const syncStateRef = useRef({ knownDocs: new Map(), hashes: new Map() });
  const syncInFlightRef = useRef(false);
  const loadInFlightRef = useRef(false);
  const lastBgSyncAtRef = useRef(0);
  const prevActiveWorkRef = useRef(false);
  const autoStagedIdsRef = useRef(new Set());

  const emailVerified = Boolean(verifiedMe?.email_verified ?? firebaseUser?.emailVerified);
  const isFirebaseSession = firebaseUser?.authType === 'firebase';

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
      !isFirebaseSession ||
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
    if (!uid || !isFirebaseSession || !auth.currentUser?.emailVerified || !defaultStorageBucket) return;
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
        // Best-effort background storage upload
      }
    }
  }

  async function load(options = {}) {
    const isPoll = Boolean(options?.isPoll);
    if (isPoll && (loadInFlightRef.current || (typeof document !== 'undefined' && document.hidden))) {
      return;
    }
    loadInFlightRef.current = true;
    try {
      const [d, c, n, t, p, a, j, b, runs, pub, s, tr, wk, tpl, notif] = await Promise.all([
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
        api(`/settings?origin=${encodeURIComponent(window.location.origin)}`),
        api('/training/profiles').catch(() => ({ active_training_profile_id: null, presets: [], profiles: [] })),
        api('/workers').catch(() => ({ workers: [] })),
        api('/templates').catch(() => []),
        api('/notifications').catch(() => ({ unread_count: 0, notifications: [] })),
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
      setSettings(s);
      setTrainingData(tr || { active_training_profile_id: null, presets: [], profiles: [] });
      setWorkersData(Array.isArray(wk?.workers) ? wk.workers : []);
      setTemplates(Array.isArray(tpl) ? tpl : []);
      setNotificationsData(notif || { unread_count: 0, notifications: [] });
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
    } finally {
      loadInFlightRef.current = false;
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
    if (!uid || !isFirebaseSession || !emailVerified || !auth.currentUser?.emailVerified) return;
    if (cloudHydratedUidRef.current === uid) return;

    let cancelled = false;
    (async () => {
      try {
        const serverSettings = await api('/settings').catch(() => null);
        if (cancelled) return;

        if (serverSettings?.cloud_purge_pending) {
          const keepChannels = serverSettings?.cloud_purge_mode === 'videos_only';
          await purgeUserCreationsFromFirestore(uid, { keepChannels });
          if (cancelled) return;
          syncStateRef.current = { knownDocs: new Map(), hashes: new Map() };
          autoStagedIdsRef.current.clear();
          await api('/workspace/confirm-cloud-reset', { method: 'POST' });
          if (cancelled) return;
          cloudHydratedUidRef.current = uid;
          lastBgSyncAtRef.current = Date.now();
          await load();
          if (cancelled) return;
          if (keepChannels) {
            await syncWorkspaceNow();
          }
          showToast(
            keepChannels
              ? 'Cleared old video renders & scripts — your channel plan is ready!'
              : 'All previous creations cleared — ready to build your fresh channel!',
          );
          return;
        }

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
          showToast(
            `Restored your saved workspace (${restored.restored_channels} channel(s), ${restored.restored_drafts} video(s)).`,
          );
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
    const poll = () => {
      void load({ isPoll: true });
    };
    const timer = setInterval(poll, hasActiveWork ? 4500 : 15000);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void load({ isPoll: true });
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [hasActiveWork]);

  function showToast(msg) {
    setNotice(msg);
    setTimeout(() => setNotice(''), 4000);
  }

  function navigateToCampaigns(batchId) {
    if (batchId) setFocusedBatchId(batchId);
    setPage('Campaigns');
    setMobileMenuOpen(false);
    try {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch {
      // ignore
    }
  }

  function navigateToUploadDraft(draftId) {
    if (draftId) setFocusedDraftId(String(draftId));
    setStudioTab('review');
    setPage('Video Studio & Upload');
    setMobileMenuOpen(false);
  }

  function navigateToStudioCreate(trendInfo = null) {
    if (trendInfo) setPreselectedTrend(trendInfo);
    setStudioTab('create');
    setPage('Video Studio & Upload');
    setMobileMenuOpen(false);
  }

  function navigateToAiManager(prompt = '') {
    if (prompt) setAiShortcutPrompt(prompt);
    setPage('Live AI Manager');
    setMobileMenuOpen(false);
  }

  async function downloadSrtFile(subtitleUrl, contentId) {
    try {
      const token = await getFreshIdToken(false);
      const resp = await fetch(`${subtitleUrl}${subtitleUrl.includes('?') ? '&' : '?'}download=1`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!resp.ok) throw new Error('Could not download .srt captions.');
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `video-${contentId}.srt`;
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
      if (message) showToast(message);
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

  async function handleResetWorkspaceCreations(includeChannels = false) {
    setBusy(true);
    setError('');
    try {
      const res = await api('/workspace/reset', {
        method: 'POST',
        body: JSON.stringify({ include_channels: Boolean(includeChannels) }),
      });
      if (isFirebaseSession && auth.currentUser?.emailVerified && firebaseUser?.uid) {
        await purgeUserCreationsFromFirestore(firebaseUser.uid, { keepChannels: !includeChannels });
        if (includeChannels) {
          syncStateRef.current = { knownDocs: new Map(), hashes: new Map() };
        } else {
          const prevKnown = syncStateRef.current?.knownDocs || new Map();
          const prevHashes = syncStateRef.current?.hashes || new Map();
          const nextKnown = new Map();
          const nextHashes = new Map();
          for (const [k, v] of prevKnown.entries()) {
            if (k.startsWith('channels/') || k.startsWith('userSettings/')) {
              nextKnown.set(k, v);
            }
          }
          for (const [k, v] of prevHashes.entries()) {
            if (k.startsWith('channels/') || k.startsWith('userSettings/')) {
              nextHashes.set(k, v);
            }
          }
          syncStateRef.current = { knownDocs: nextKnown, hashes: nextHashes };
        }
        autoStagedIdsRef.current.clear();
        await api('/workspace/confirm-cloud-reset', { method: 'POST' });
      }
      setFocusedBatchId('');
      setFocusedDraftId('');
      setPreselectedTrend(null);
      await load();
      if (!includeChannels) {
        void syncWorkspaceNow();
      }
      showToast(
        `Wiped ${res.deleted_drafts} video(s) & script(s)${includeChannels ? ` and ${res.deleted_channels} channel(s)` : ' (channel plan preserved)'}.`,
      );
      if (includeChannels) {
        setChannelsTab('channels');
        setPage('Channels & Insights');
      }
      return res;
    } catch (e) {
      setError(formatCloudErrorMessage(e));
      return null;
    } finally {
      setBusy(false);
    }
  }

  const readyVideoCount = useMemo(
    () => drafts.filter((d) => (d.rendered_url || d.staged_video_url) && d.status !== 'canceled').length,
    [drafts],
  );
  const activeCampaignCount = useMemo(
    () => batches.filter((b) => !['canceled', 'published'].includes(b.current_phase)).length,
    [batches],
  );

  const onlineWorkerCount = useMemo(
    () => workersData.filter((w) => w.status === 'online' || w.status === 'busy').length,
    [workersData],
  );

  const navItems = [
    { key: 'Campaigns', label: 'Campaigns', icon: LayoutDashboard, count: activeCampaignCount || undefined },
    { key: 'Live AI Manager', label: 'Live AI Manager', icon: MessageSquare },
    { key: 'Channels & Insights', label: 'Channels & Insights', icon: Radio, count: channels.length || undefined },
    { key: 'Video Studio & Upload', label: 'Video Studio & Upload', icon: Clapperboard, count: readyVideoCount || undefined },
    { key: 'Automation Center', label: 'Automation Center', icon: Activity },
    { key: 'Workers & AI Router', label: 'Workers & AI Router', icon: Cpu, count: onlineWorkerCount || undefined },
    {
      key: 'AI Training & Characters',
      label: 'AI Training & Characters',
      icon: Sliders,
      count: trainingData?.profiles?.length || undefined,
    },
    { key: 'Account & Settings', label: 'Account & Settings', icon: Settings },
    ...(firebaseUser?.isAdmin
      ? [{ key: 'Admin Console', label: 'Admin Console', icon: ShieldCheck }]
      : []),
  ];

  const pageDescriptions = {
    Campaigns: 'See every video campaign clearly from idea to script, animated explainer or real scenes, and ready to publish.',
    'Live AI Manager': 'Talk or type live to your AI manager to plan videos, check real analytics, and publish.',
    'Channels & Insights': 'Connect your YouTube or Instagram channels and discover trending stories for your audience.',
    'Video Studio & Upload': 'Create Shorts, 16:9 Long-Form videos, or Storyteller Series, run quality checks, and upload.',
    'Automation Center': 'Control offline-first automation, monitor internet/API/Ollama health, manage schedules, and recover queued uploads.',
    'Workers & AI Router': 'Manage your Windows RTX 3060 local Ollama/FFmpeg worker, AI routing policies, and usage ledger.',
    'AI Training & Characters': 'Design explainer characters, manage RAG knowledge memory, and export QLoRA training datasets.',
    'Account & Settings': 'Manage safety controls, daily 10 AM IST reports, team RBAC permissions, and audit logs.',
    'Admin Console': 'Monitor linked social accounts across tenants, inspect Meta data deletion callbacks, review audit logs, and dispatch reports.',
  };

  const avatarLetter = (firebaseUser?.displayName || firebaseUser?.email || 'U').charAt(0).toUpperCase();

  return (
    <div className="app-shell">
      {mobileMenuOpen && <div className="mobile-backdrop" onClick={() => setMobileMenuOpen(false)} />}

      <aside className={`sidebar ${mobileMenuOpen ? 'mobile-open' : ''}`}>
        <div className="brand">
          <div className="brand-mark">
            <Sparkles size={19} />
          </div>
          <div>
            <b>
              CONTENT<span>OS</span>
            </b>
            <small>Video Campaign Studio</small>
          </div>
          <button
            type="button"
            className="mobile-close"
            onClick={() => setMobileMenuOpen(false)}
            aria-label="Close navigation"
          >
            <X size={16} />
          </button>
        </div>

        <div className="workspace">
          <div className="workspace-icon">{avatarLetter}</div>
          <div>
            <b>{firebaseUser.displayName || 'Creator Studio'}</b>
            <small>
              {channels.length} {channels.length === 1 ? 'channel' : 'channels'} connected
            </small>
          </div>
        </div>

        <div className="nav-label">Workspace</div>
        <nav>
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.key}
                type="button"
                className={`nav-item ${page === item.key ? 'selected' : ''}`}
                onClick={() => {
                  setPage(item.key);
                  setMobileMenuOpen(false);
                }}
              >
                <Icon size={17} />
                <span>{item.label}</span>
                {item.count !== undefined && <span className="nav-count">{item.count}</span>}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-bottom">
          <div className="safety-card">
            <div className="safety-card-title">Upload Protection</div>
            <p>
              {settings.simulation_mode
                ? 'Test Mode is ON — videos stay private until you enable live upload.'
                : 'Live Upload Mode is ON — approved videos can upload to connected channels.'}
            </p>
          </div>

          <div className="profile">
            <div className="avatar">{avatarLetter}</div>
            <div>
              <b>{firebaseUser.email}</b>
              <small>{emailVerified ? 'Verified account' : 'Verify email'}</small>
            </div>
            <button type="button" className="logout-btn" onClick={onLogout} title="Sign out">
              <LogOut size={13} /> Exit
            </button>
          </div>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div className="crumb">
            <button
              type="button"
              className="mobile-menu"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open menu"
            >
              <Menu size={17} />
            </button>
            <span className="crumb-root">Studio</span>
            <span className="crumb-sep">/</span>
            <strong>{page}</strong>
          </div>
          <div className="top-actions">
            <button
              type="button"
              className={`button sm ${settings.emergency_stop ? 'danger-soft' : 'secondary'}`}
              disabled={busy}
              onClick={() =>
                act(
                  () =>
                    api('/emergency-stop', {
                      method: 'POST',
                      body: JSON.stringify({ active: !settings.emergency_stop }),
                    }),
                  settings.emergency_stop ? 'Emergency Stop cleared' : 'Emergency Stop ACTIVATED across workspace',
                )
              }
            >
              <ShieldAlert size={14} /> {settings.emergency_stop ? 'Resume Studio' : 'Emergency Stop'}
            </button>
            <div className="notif-wrap">
              <button
                type="button"
                className="button secondary sm"
                onClick={() => setNotifOpen((v) => !v)}
                aria-label="Notifications"
              >
                <Bell size={14} />
                {notificationsData.unread_count > 0 ? `Alerts (${notificationsData.unread_count})` : 'Alerts'}
              </button>
              {notifOpen && (
                <div className="notif-popover">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <b style={{ fontSize: 13 }}>Notifications ({notificationsData.unread_count} unread)</b>
                    <div style={{ display: 'flex', gap: 8 }}>
                      {notificationsData.unread_count > 0 && (
                        <button
                          type="button"
                          className="text-button"
                          style={{ fontSize: 12 }}
                          onClick={() =>
                            act(
                              () => api('/notifications/all/read', { method: 'POST' }),
                              'All notifications marked read',
                            )
                          }
                        >
                          Mark all read
                        </button>
                      )}
                      <button type="button" className="text-button" style={{ fontSize: 12 }} onClick={() => setNotifOpen(false)}>
                        Close
                      </button>
                    </div>
                  </div>
                  {(notificationsData.notifications || []).length === 0 ? (
                    <div className="meta-line">No alerts yet. Quality gate, worker, and report notices appear here.</div>
                  ) : (
                    (notificationsData.notifications || []).slice(0, 12).map((nt) => (
                      <div key={nt.id} className={`notif-item ${!nt.read ? 'unread' : ''}`}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, alignItems: 'center' }}>
                          <b style={{ fontSize: 12.5 }}>{nt.title}</b>
                          <span className={`status-text ${nt.severity === 'critical' ? 'err' : nt.severity === 'warning' ? 'warn' : 'info'}`}>
                            {nt.category}
                          </span>
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{nt.message}</div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 2 }}>
                          <span className="meta-line" style={{ margin: 0, fontSize: 11 }}>
                            {nt.created_at ? new Date(nt.created_at).toLocaleString() : ''}
                          </span>
                          {!nt.read && (
                            <button
                              type="button"
                              className="text-button"
                              style={{ fontSize: 11 }}
                              onClick={() => act(() => api(`/notifications/${nt.id}/read`, { method: 'POST' }))}
                            >
                              Mark read
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
            <button type="button" className="button secondary sm" onClick={() => navigateToAiManager()}>
              <MessageSquare size={14} /> Ask AI Manager
            </button>
            <button type="button" className="button primary sm" onClick={() => navigateToStudioCreate()}>
              <Plus size={14} /> New Video
            </button>
          </div>
        </header>

        <div className="page-content">
          {settings.emergency_stop && (
            <div className="emergency-banner">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <ShieldAlert size={18} />
                <div>
                  <b>EMERGENCY STOP ACTIVE</b>
                  <div style={{ fontSize: 12.5 }}>
                    Autonomous channel runs, scheduled jobs, and live publishing are paused until you resume.
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="button secondary sm"
                disabled={busy}
                onClick={() =>
                  act(
                    () => api('/emergency-stop', { method: 'POST', body: JSON.stringify({ active: false }) }),
                    'Emergency Stop cleared',
                  )
                }
              >
                <Play size={13} /> Clear Emergency Stop
              </button>
            </div>
          )}

          {isFirebaseSession && !emailVerified && (
            <div className="callout" style={{ marginBottom: 16, justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}>
              <span>
                Please verify your email address ({firebaseUser.email}) to keep your workspace backed up safely.
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="button secondary sm"
                  onClick={() => act(() => resendVerificationEmail(), 'Verification email sent')}
                >
                  Resend email
                </button>
                <button
                  type="button"
                  className="button primary sm"
                  onClick={async () => {
                    await reloadFirebaseUser();
                    await onRefreshAuth();
                    await load();
                  }}
                >
                  I verified my email
                </button>
              </div>
            </div>
          )}

          <div className="page-heading">
            <div>
              <h1>{page === 'Campaigns' ? 'Your Video Campaigns' : page}</h1>
              <p>{pageDescriptions[page]}</p>
            </div>
            <div className="heading-actions">
              <button type="button" className="button secondary" onClick={() => act(load, 'Updated')}>
                <RefreshCw size={15} /> Refresh
              </button>
            </div>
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
          {notice && (
            <div className="toast">
              <CheckCircle2 size={16} />
              <span>{notice}</span>
            </div>
          )}

          {page === 'Campaigns' && (
            <CampaignBoardPage
              channels={channels}
              batches={batches}
              drafts={drafts}
              dashboard={dashboard}
              published={published}
              settings={settings}
              focusedBatchId={focusedBatchId}
              act={act}
              busy={busy}
              setError={setError}
              onDownloadSrt={downloadSrtFile}
              onNewCampaign={() => navigateToStudioCreate()}
              onOpenChannels={() => {
                setChannelsTab('channels');
                setPage('Channels & Insights');
              }}
              onTalkToAi={(promptText) => navigateToAiManager(promptText || '')}
              onReviewAndUpload={(draftId) => navigateToUploadDraft(draftId)}
              onResetCreations={handleResetWorkspaceCreations}
            />
          )}

          {page === 'Live AI Manager' && (
            <LiveAiManagerPage
              channels={channels}
              agentRuns={agentRuns}
              settings={settings}
              initialPrompt={aiShortcutPrompt}
              onConsumeInitialPrompt={() => setAiShortcutPrompt('')}
              act={act}
              busy={busy}
              setError={setError}
              showToast={showToast}
              load={load}
              onOpenCampaigns={() => setPage('Campaigns')}
              onOpenChannels={() => {
                setChannelsTab('channels');
                setPage('Channels & Insights');
              }}
              onOpenUpload={() => navigateToUploadDraft()}
            />
          )}

          {page === 'Channels & Insights' && (
            <ChannelsAndInsightsPage
              subtab={channelsTab}
              setSubtab={setChannelsTab}
              channels={channels}
              niches={niches}
              trends={trends}
              settings={settings}
              trainingProfiles={trainingData?.profiles || []}
              act={act}
              busy={busy}
              setError={setError}
              setNotice={showToast}
              load={load}
              syncStateRef={syncStateRef}
              onDraftFromTrend={(trendInfo) => navigateToStudioCreate(trendInfo)}
              onCampaignQueued={(batchId) => navigateToCampaigns(batchId)}
            />
          )}

          {page === 'Video Studio & Upload' && (
            <VideoStudioPage
              subtab={studioTab}
              setSubtab={setStudioTab}
              channels={channels}
              trends={trends}
              drafts={drafts}
              assets={assets}
              jobs={jobs}
              published={published}
              dashboard={dashboard}
              settings={settings}
              templates={templates}
              trainingProfiles={trainingData?.profiles || []}
              firebaseUser={firebaseUser}
              preselectedTrend={preselectedTrend}
              onClearPreselectedTrend={() => setPreselectedTrend(null)}
              focusedDraftId={focusedDraftId}
              onClearFocusedDraft={() => setFocusedDraftId('')}
              onCampaignStarted={(batchId) => navigateToCampaigns(batchId)}
              onOpenChannels={() => {
                setChannelsTab('channels');
                setPage('Channels & Insights');
              }}
              onOpenTraining={() => setPage('AI Training & Characters')}
              onDownloadSrt={downloadSrtFile}
              onWipeVideos={() => handleResetWorkspaceCreations(false)}
              act={act}
              busy={busy}
              setError={setError}
              showToast={showToast}
            />
          )}

          {page === 'Workers & AI Router' && (
            <WorkersAndAiRouterPage
              workers={workersData}
              settings={settings}
              act={act}
              busy={busy}
              setError={setError}
              showToast={showToast}
            />
          )}

          {page === 'AI Training & Characters' && (
            <AiTrainingAndCharactersPage
              trainingData={trainingData}
              settings={settings}
              channels={channels}
              act={act}
              busy={busy}
              setError={setError}
              showToast={showToast}
            />
          )}

          {page === 'Account & Settings' && (
            <AccountSettingsPage
              firebaseUser={firebaseUser}
              verifiedMe={verifiedMe}
              settings={settings}
              trainingProfiles={trainingData?.profiles || []}
              onRefreshAuth={onRefreshAuth}
              onRefreshSettings={load}
              onLogout={onLogout}
              act={act}
              busy={busy}
              setError={setError}
              showToast={showToast}
              syncStateRef={syncStateRef}
              onResetCreations={handleResetWorkspaceCreations}
            />
          )}

          {page === 'Automation Center' && (
            <AutomationDashboard
              showToast={showToast}
              setError={setError}
              onNavigate={setPage}
            />
          )}

          {page === 'Admin Console' && firebaseUser?.isAdmin && (
            <AdminConnectedAccounts showToast={showToast} setError={setError} />
          )}
        </div>
      </main>
    </div>
  );
}

/* ============================================================================
   1. CAMPAIGN BOARD (DEFAULT HUMAN-CLEAR HOME)
   ============================================================================ */

function CampaignBoardPage({
  channels,
  batches,
  drafts,
  dashboard,
  published,
  settings,
  focusedBatchId,
  act,
  busy,
  setError,
  onDownloadSrt,
  onNewCampaign,
  onOpenChannels,
  onTalkToAi,
  onReviewAndUpload,
  onResetCreations,
}) {
  const [filter, setFilter] = useState('all'); // 'all' | 'active' | 'ready'
  const [quickPrompt, setQuickPrompt] = useState('');
  const [previewUrls, setPreviewUrls] = useState({});
  const previewBlobUrlsRef = useRef(new Set());
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resetIncludeChannels, setResetIncludeChannels] = useState(false);

  useEffect(() => {
    const tracked = previewBlobUrlsRef.current;
    return () => {
      for (const u of tracked) {
        URL.revokeObjectURL(u);
      }
      tracked.clear();
    };
  }, []);

  const readyVideosCount = drafts.filter(
    (d) => (d.rendered_url || d.staged_video_url) && d.status !== 'canceled' && d.status !== 'published',
  ).length;
  const activeCampaignsCount = batches.filter((b) => !['canceled', 'published'].includes(b.current_phase)).length;
  const connectedChannelsCount = channels.filter((c) => c.connected).length;
  const autoPilotChannels = channels.filter((c) => c.agent_enabled || c.automation_mode === 'auto');
  const fullAutoChannels = channels.filter((c) => c.agent_enabled && c.agent_auto_approve && c.automation_mode === 'auto');
  const cloudAutoChannels = channels.filter(
    (c) => c.execution_preference === 'cloud' && c.agent_enabled && c.agent_auto_approve && c.automation_mode === 'auto',
  );
  const independentActive = Boolean(settings?.automation_enabled) && fullAutoChannels.length > 0;
  const cloudAiFullyActive = Boolean(settings?.automation_enabled) && cloudAutoChannels.length === channels.length;
  const primaryChannel = channels[0] || null;

  async function enableFullIndependentMode() {
    if (!channels.length) return;
    await act(
      () =>
        api('/automation/cloud-ai-mode', {
          method: 'POST',
          body: JSON.stringify({}),
        }),
      'Cloud Run Automatic + AI Mode enabled — channels now draft, render on Cloud, approve & schedule automatically',
    );
  }

  const filteredBatches = useMemo(() => {
    const sorted = focusedBatchId
      ? [...batches].sort((a, b) => (a.batch_id === focusedBatchId ? -1 : b.batch_id === focusedBatchId ? 1 : 0))
      : batches;
    if (filter === 'active') {
      return sorted.filter((b) => ['generating_scripts', 'rendering_videos', 'scripts_ready'].includes(b.current_phase));
    }
    if (filter === 'ready') {
      return sorted.filter((b) => ['completed', 'published'].includes(b.current_phase));
    }
    return sorted;
  }, [batches, focusedBatchId, filter]);

  async function togglePreview(item) {
    const existingUrl = previewUrls[item.id];
    if (existingUrl) {
      if (existingUrl.startsWith('blob:')) {
        URL.revokeObjectURL(existingUrl);
        previewBlobUrlsRef.current.delete(existingUrl);
      }
      setPreviewUrls((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      return;
    }
    try {
      setError('');
      if (item.rendered_url) {
        if (item.channel_id && item.id) {
          try {
            const streamUrl = await fetchSignedMediaUrl(item.channel_id, item.id);
            setPreviewUrls((prev) => ({ ...prev, [item.id]: streamUrl }));
            return;
          } catch {
            // fall back to authenticated blob fetch below
          }
        }
        try {
          const blobUrl = await fetchAuthenticatedBlobUrl(item.rendered_url);
          previewBlobUrlsRef.current.add(blobUrl);
          setPreviewUrls((prev) => ({ ...prev, [item.id]: blobUrl }));
          return;
        } catch (err) {
          if (!item.staged_video_url) throw err;
        }
      }
      if (item.staged_video_url) {
        setPreviewUrls((prev) => ({ ...prev, [item.id]: item.staged_video_url }));
      }
    } catch (e) {
      setError(e.message);
    }
  }

  function submitQuickAiCommand(e) {
    e.preventDefault();
    if (!quickPrompt.trim()) {
      onTalkToAi('');
      return;
    }
    onTalkToAi(quickPrompt.trim());
    setQuickPrompt('');
  }

  return (
    <>
      <div className="hero-strip">
        <div className="hero-copy">
          <div className="hero-icon">
            <Sparkles size={20} />
          </div>
          <div>
            <div className="hero-title">
              {channels.length === 0
                ? 'Step 1: Add your first channel to get started'
                : batches.length === 0
                  ? 'Ready to launch your first video campaign'
                  : `Tracking ${batches.length} video campaign${batches.length === 1 ? '' : 's'}`}
            </div>
            <p>
              Each campaign moves smoothly through 4 clear stages: Ideas &amp; Sources, Script &amp; Voice, Video &amp; Captions, and Ready to Publish.
            </p>
          </div>
        </div>
        <div className="hero-buttons">
          {channels.length === 0 ? (
            <button type="button" className="button primary" onClick={onOpenChannels}>
              <Plus size={16} /> Add Channel First
            </button>
          ) : (
            <button type="button" className="button primary" onClick={onNewCampaign}>
              <Plus size={16} /> New Video Campaign
            </button>
          )}
          <button type="button" className="button secondary" onClick={() => onTalkToAi('')}>
            <MessageSquare size={16} /> Talk to AI Manager
          </button>
        </div>
      </div>

      <div className="stats-grid">
        <div className="stat-card">
          <div className="stat-top">
            <span>Active Campaigns</span>
            <Clapperboard size={16} />
          </div>
          <div className="stat-value">{activeCampaignsCount}</div>
          <div className="stat-sub">Scripts &amp; renders in progress</div>
        </div>
        <div className="stat-card">
          <div className="stat-top">
            <span>Videos Ready to Post</span>
            <Video size={16} />
          </div>
          <div className="stat-value">{readyVideosCount}</div>
          <div className="stat-sub">With voiceover &amp; subtitles</div>
        </div>
        <div className="stat-card">
          <div className="stat-top">
            <span>Published Videos</span>
            <ArrowUpRight size={16} />
          </div>
          <div className="stat-value">{published.length || dashboard?.published_today || 0}</div>
          <div className="stat-sub">Confirmed on YouTube &amp; Instagram</div>
        </div>
        <div className="stat-card">
          <div className="stat-top">
            <span>Connected Channels</span>
            <Radio size={16} />
          </div>
          <div className="stat-value">{connectedChannelsCount}</div>
          <div className="stat-sub">Out of {channels.length} profile(s)</div>
        </div>
      </div>

      {channels.length > 0 && (
        <div
          className="panel"
          style={{
            marginBottom: 16,
            padding: '14px 18px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
            borderColor: independentActive ? '#bbf7d0' : '#fed7aa',
            background: independentActive ? '#f0fdf4' : '#fffbeb',
          }}
        >
          <div style={{ display: 'grid', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Bot size={16} color={independentActive ? '#15803d' : '#b45309'} />
              <b style={{ fontSize: 14, color: independentActive ? '#14532d' : '#78350f' }}>
                {cloudAiFullyActive
                  ? 'Cloud Run Automatic · AI Mode Running'
                  : independentActive
                    ? 'Independent Auto-Pilot is Running'
                    : settings?.automation_enabled && autoPilotChannels.length === 0
                      ? 'Global Automation is ON, but Channel Auto-Pilot is OFF'
                      : 'Cloud Automatic AI Mode is Paused'}
              </b>
              <span className={`status-text ${independentActive ? 'ok' : 'warn'}`}>
                {settings?.automation_enabled ? 'Queue ON' : 'Queue Paused'} · {autoPilotChannels.length}/{channels.length} Channel Auto · {cloudAutoChannels.length}/{channels.length} Cloud
              </span>
              <span className={`status-text ${settings?.simulation_mode ? 'warn' : 'ok'}`}>
                {settings?.simulation_mode ? 'Test Mode (Uploads Blocked)' : 'Live Upload Ready'}
              </span>
            </div>
            <div className="meta-line">
              {cloudAiFullyActive
                ? 'AI Manager automatically plans topics, writes scripts, generates Gemini voiceover, renders synced MP4s in Cloud Run, and saves zero-SMTP daily digests.'
                : 'Enable Cloud Run Automatic + AI Mode so your channels draft, render on Cloud (no local worker PC required), approve, and schedule automatically.'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {!cloudAiFullyActive && (
              <button
                type="button"
                className="button primary sm"
                disabled={busy}
                onClick={enableFullIndependentMode}
              >
                <Sparkles size={14} /> Enable Cloud Run AI Mode
              </button>
            )}
            {primaryChannel && (
              <button
                type="button"
                className="button secondary sm"
                disabled={busy}
                onClick={() =>
                  act(
                    () =>
                      api('/agent/run', {
                        method: 'POST',
                        body: JSON.stringify({
                          channel_id: primaryChannel.id,
                          allow_auto_approve: Boolean(primaryChannel.agent_auto_approve || primaryChannel.automation_mode === 'auto'),
                        }),
                      }),
                    `AI Manager ran an independent cycle for ${primaryChannel.name}`,
                  )
                }
              >
                <RefreshCw size={14} /> Run Cycle Now
              </button>
            )}
          </div>
        </div>
      )}

      {channels.length > 0 && (
        <form className="panel" style={{ marginBottom: 18, padding: '14px 18px' }} onSubmit={submitQuickAiCommand}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <Bot size={18} color="#1d4ed8" />
            <input
              className="quick-command-input"
              value={quickPrompt}
              onChange={(e) => setQuickPrompt(e.target.value)}
              placeholder='Tell your AI Manager what to do (e.g. "Check analytics and publish my ready video")…'
            />
            <button type="submit" className="button primary">
              <Send size={14} /> Send to AI Manager
            </button>
            <button type="button" className="button secondary" onClick={() => onTalkToAi('')}>
              <Mic size={14} /> Voice Chat
            </button>
          </div>
        </form>
      )}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
        <div className="subtabs" style={{ marginBottom: 0 }}>
          <button type="button" className={`subtab ${filter === 'all' ? 'active' : ''}`} onClick={() => setFilter('all')}>
            All Campaigns ({batches.length})
          </button>
          <button type="button" className={`subtab ${filter === 'active' ? 'active' : ''}`} onClick={() => setFilter('active')}>
            In Progress ({activeCampaignsCount})
          </button>
          <button type="button" className={`subtab ${filter === 'ready' ? 'active' : ''}`} onClick={() => setFilter('ready')}>
            Ready &amp; Published ({batches.filter((b) => ['completed', 'published'].includes(b.current_phase)).length})
          </button>
        </div>

        {(batches.length > 0 || drafts.length > 0 || channels.length > 0) && (
          <button
            type="button"
            className="button danger-soft sm"
            disabled={busy}
            onClick={() => setConfirmResetOpen((v) => !v)}
          >
            <Trash2 size={14} /> Reset All Creations
          </button>
        )}
      </div>

      {confirmResetOpen && (
        <div className="panel" style={{ marginBottom: 16, borderColor: 'var(--err-border)', background: 'var(--err-bg)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <b style={{ color: 'var(--err-text)' }}>Fresh Start: Reset all drafts, videos, trends &amp; campaigns</b>
              <div className="meta-line">Removes old creations so you can launch a brand-new channel type cleanly.</div>
              <label className="checkbox-row" style={{ marginTop: 8 }}>
                <input
                  type="checkbox"
                  checked={resetIncludeChannels}
                  onChange={(e) => setResetIncludeChannels(e.target.checked)}
                />
                <span>Also remove old channels to build a fresh channel type</span>
              </label>
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button
                type="button"
                className="danger-btn"
                disabled={busy}
                onClick={async () => {
                  await onResetCreations(resetIncludeChannels);
                  setConfirmResetOpen(false);
                }}
              >
                Confirm Fresh Reset
              </button>
              <button type="button" className="button secondary sm" onClick={() => setConfirmResetOpen(false)}>
                Keep Current Work
              </button>
            </div>
          </div>
        </div>
      )}

      {filteredBatches.length ? (
        <div className="campaign-list">
          {filteredBatches.map((b) => {
            const activeTarget = Math.max(1, b.total_items - b.canceled_count);
            const scriptsDone = b.scripts_completed >= activeTarget;
            const videosDone = b.videos_completed >= activeTarget;
            const allPublished = b.published_count >= activeTarget;
            const isCanceled = b.current_phase === 'canceled';

            const statusBadgeClass =
              isCanceled
                ? 'err'
                : allPublished || videosDone
                  ? 'ok'
                  : b.current_phase === 'failed'
                    ? 'err'
                    : 'info';

            const statusLabel =
              isCanceled
                ? 'Canceled'
                : allPublished
                  ? 'All Published'
                  : videosDone
                    ? 'Ready to Publish'
                    : b.current_phase === 'rendering_videos'
                      ? `Creating Videos (${b.overall_progress}%)`
                      : b.current_phase === 'generating_scripts'
                        ? `Writing Scripts (${b.overall_progress}%)`
                        : b.current_phase === 'failed'
                          ? 'Needs Attention'
                          : 'Scripts Ready';

            const firstReadyItem = b.items.find((it) => it.rendered_url || it.staged_video_url);

            return (
              <article
                key={b.batch_id}
                className={`campaign-card ${focusedBatchId === b.batch_id ? 'focused' : ''}`}
              >
                <div className="campaign-head">
                  <div>
                    <h2 className="campaign-title">
                      {b.is_batch ? `Campaign: ${b.content_kind || b.batch_id}` : b.items[0]?.title || `Video #${b.items[0]?.id}`}
                    </h2>
                    <div className="meta-line">
                      {b.channel_name} ({b.platform === 'youtube' ? 'YouTube' : 'Instagram'})
                      {b.content_kind ? ` · Style: ${b.content_kind}` : ''} · {b.total_items}{' '}
                      {b.total_items === 1 ? 'video' : 'videos'} · {b.videos_completed} finished
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span className={`status-text ${statusBadgeClass}`}>
                      {(b.current_phase === 'generating_scripts' || b.current_phase === 'rendering_videos') && (
                        <LoaderCircle size={13} className="spin" />
                      )}
                      {statusLabel}
                    </span>
                    {firstReadyItem && (
                      <button
                        type="button"
                        className="button primary sm"
                        onClick={() => onReviewAndUpload(firstReadyItem.id)}
                      >
                        <Send size={13} /> Review &amp; Upload
                      </button>
                    )}
                    {b.is_batch && !isCanceled && !allPublished && (
                      <button
                        type="button"
                        className="button danger-soft sm"
                        disabled={busy}
                        onClick={() =>
                          act(() => api(`/batches/${b.batch_id}/cancel`, { method: 'POST' }), 'Campaign canceled')
                        }
                      >
                        Cancel Campaign
                      </button>
                    )}
                  </div>
                </div>

                {!isCanceled && !allPublished && (
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${Math.max(4, b.overall_progress || 0)}%` }} />
                  </div>
                )}

                <div className="stage-rail">
                  <div className={`stage-step ${isCanceled ? '' : 'done'}`}>
                    <small>Step 1</small>
                    <b>Ideas &amp; Sources</b>
                    <small>Topic picked</small>
                  </div>
                  <div
                    className={`stage-step ${
                      scriptsDone ? 'done' : b.current_phase === 'generating_scripts' ? 'active' : ''
                    }`}
                  >
                    <small>Step 2</small>
                    <b>Script &amp; Voice</b>
                    <small>
                      {b.scripts_completed} of {b.total_items} written
                    </small>
                  </div>
                  <div
                    className={`stage-step ${
                      videosDone ? 'done' : b.current_phase === 'rendering_videos' ? 'active' : ''
                    }`}
                  >
                    <small>Step 3</small>
                    <b>Video &amp; Captions</b>
                    <small>
                      {b.videos_completed} of {b.total_items} rendered
                    </small>
                  </div>
                  <div className={`stage-step ${allPublished ? 'done' : videosDone ? 'active' : ''}`}>
                    <small>Step 4</small>
                    <b>Ready / Published</b>
                    <small>
                      {b.published_count} posted · {b.approved_count} approved
                    </small>
                  </div>
                </div>

                {b.waves?.length > 1 && (
                  <div className="meta-line">
                    {b.waves.map((w) => `Wave ${w.wave_index + 1}: ${w.videos_done}/${w.total} videos ready`).join('  ·  ')}
                  </div>
                )}

                <div className="campaign-items">
                  {b.items.map((it) => (
                    <div key={it.id} style={{ display: 'grid', gap: 8 }}>
                      <div className="campaign-item-row">
                        <div style={{ flex: 1, minWidth: 220 }}>
                          <b>{it.title || it.topic}</b>
                          <div className="meta-line">
                            {getFriendlyItemStatus(it)}
                            {it.job_error ? ` — ${it.job_error}` : ''}
                          </div>
                          {!it.rendered_url && !it.staged_video_url && it.job_type === 'render' && it.job_status === 'running' && (
                            <div className="progress-track" style={{ marginTop: 6, height: 5 }}>
                              <div className="progress-fill" style={{ width: `${Math.max(5, it.job_progress || 0)}%` }} />
                            </div>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          {it.subtitle_url && (
                            <button
                              type="button"
                              className="button secondary sm"
                              onClick={() => onDownloadSrt(it.subtitle_url, it.id)}
                            >
                              <Download size={13} /> Captions (.srt)
                            </button>
                          )}
                          {(it.rendered_url || it.staged_video_url) && (
                            <>
                              <button
                                type="button"
                                className="button secondary sm"
                                onClick={() => togglePreview(it)}
                              >
                                {previewUrls[it.id] ? 'Hide Video' : 'Watch Video'}
                              </button>
                              <button
                                type="button"
                                className="button primary sm"
                                onClick={() => onReviewAndUpload(it.id)}
                              >
                                Upload Video
                              </button>
                            </>
                          )}
                          {it.status !== 'canceled' && it.status !== 'published' && (
                            <button
                              type="button"
                              className="delete-link"
                              disabled={busy}
                              onClick={() => act(() => api(`/content/${it.id}/cancel`, { method: 'POST' }), 'Video canceled')}
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                      </div>
                      {previewUrls[it.id] && <StudioVideoPlayer item={it} src={previewUrls[it.id]} />}
                    </div>
                  ))}
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <section className="panel">
          <Empty
            icon={Clapperboard}
            title={channels.length === 0 ? 'Connect your first channel' : 'No video campaigns yet'}
            body={
              channels.length === 0
                ? 'Start by adding your YouTube or Instagram channel, then create videos or talk to your AI Manager.'
                : 'Create a single video, launch a 3-day wave campaign, or ask your AI Manager to build one for you.'
            }
            actionLabel={channels.length === 0 ? 'Add Channel' : 'Create First Campaign'}
            action={channels.length === 0 ? onOpenChannels : onNewCampaign}
          />
        </section>
      )}
    </>
  );
}

/* ============================================================================
   2. LIVE AI MANAGER (TWO-WAY TEXT + VOICE + ANALYTICS PUBLISHING)
   ============================================================================ */

function LiveAiManagerPage({
  channels,
  agentRuns,
  settings,
  initialPrompt,
  onConsumeInitialPrompt,
  act,
  busy,
  setError,
  showToast,
  load,
  onOpenCampaigns,
  onOpenChannels,
  onOpenUpload,
}) {
  const [selectedChannelId, setSelectedChannelId] = useState('');
  const [messages, setMessages] = useState([]);
  const [loadingChat, setLoadingChat] = useState(false);
  const [sending, setSending] = useState(false);
  const [streamStatus, setStreamStatus] = useState('');
  const [streamingText, setStreamingText] = useState('');
  const [inputText, setInputText] = useState('');
  const [speakReply, setSpeakReply] = useState(true);
  const [allowLivePublish, setAllowLivePublish] = useState(false);

  // Voice capture states
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const [liveTalkActive, setLiveTalkActive] = useState(false);
  const [liveTalkPhase, setLiveTalkPhase] = useState('idle'); // 'idle' | 'listening' | 'transcribing' | 'thinking' | 'speaking'
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const recTimerRef = useRef(null);
  const recognitionRef = useRef(null);
  const chatEndRef = useRef(null);
  const activeAudioRef = useRef(null);
  const chatAbortRef = useRef(null);
  const liveTalkActiveRef = useRef(false);
  const liveTalkSilentTurnsRef = useRef(0);
  const liveTalkRestartTimerRef = useRef(null);
  const vadCtxRef = useRef(null);
  const vadRafRef = useRef(null);
  const vadMaxTimerRef = useRef(null);
  const activeMicStreamRef = useRef(null);

  // Channel analytics + policy side panel state
  const [liveAnalytics, setLiveAnalytics] = useState(null);
  const [loadingAnalytics, setLoadingAnalytics] = useState(false);
  const [agentEnabled, setAgentEnabled] = useState(false);
  const [agentAutoApprove, setAgentAutoApprove] = useState(false);
  const [agentAutoPublish, setAgentAutoPublish] = useState(false);
  const [agentGoal, setAgentGoal] = useState('');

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
    setAgentAutoPublish(selectedChannel.automation_mode === 'auto');
    setAgentGoal(selectedChannel.agent_goal || '');
    loadConversation(selectedChannel.id);
    setLiveAnalytics(null);
  }, [selectedChannel?.id, selectedChannel?.agent_enabled, selectedChannel?.agent_auto_approve, selectedChannel?.automation_mode]);

  useEffect(() => {
    if (initialPrompt) {
      setInputText(initialPrompt);
      onConsumeInitialPrompt?.();
    }
  }, [initialPrompt]);

  useEffect(() => {
    try {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    } catch {
      // ignore
    }
  }, [messages.length, sending, streamingText]);

  function cleanupVadResources() {
    if (vadRafRef.current) {
      cancelAnimationFrame(vadRafRef.current);
      vadRafRef.current = null;
    }
    if (vadMaxTimerRef.current) {
      clearTimeout(vadMaxTimerRef.current);
      vadMaxTimerRef.current = null;
    }
    if (liveTalkRestartTimerRef.current) {
      clearTimeout(liveTalkRestartTimerRef.current);
      liveTalkRestartTimerRef.current = null;
    }
    if (vadCtxRef.current) {
      try {
        void vadCtxRef.current.close();
      } catch {
        // ignore close errors
      }
      vadCtxRef.current = null;
    }
  }

  function stopActivePlayback() {
    if (activeAudioRef.current) {
      activeAudioRef.current.onended = null;
      activeAudioRef.current.onerror = null;
      activeAudioRef.current.pause();
      activeAudioRef.current = null;
    }
    try {
      window.speechSynthesis?.cancel();
    } catch {
      // ignore
    }
  }

  function stopLiveTalk() {
    liveTalkActiveRef.current = false;
    liveTalkSilentTurnsRef.current = 0;
    setLiveTalkActive(false);
    setLiveTalkPhase('idle');
    cleanupVadResources();
    stopActivePlayback();
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.onstop = null;
        mediaRecorderRef.current.stop();
      } catch {
        // ignore
      }
    }
    mediaRecorderRef.current = null;
    if (activeMicStreamRef.current) {
      activeMicStreamRef.current.getTracks().forEach((t) => t.stop());
      activeMicStreamRef.current = null;
    }
    if (recTimerRef.current) {
      clearInterval(recTimerRef.current);
      recTimerRef.current = null;
    }
    setIsRecording(false);
    setIsTranscribing(false);
  }

  useEffect(() => {
    return () => {
      stopLiveTalk();
    };
  }, []);

  useEffect(() => {
    if (liveTalkActiveRef.current) {
      stopLiveTalk();
    }
  }, [selectedChannelId]);

  async function loadConversation(chId) {
    if (!chId) return;
    setLoadingChat(true);
    try {
      const history = await api(`/agent/chat?channel_id=${chId}`);
      setMessages(history || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingChat(false);
    }
  }

  function playAgentAudio(msg, onComplete) {
    stopActivePlayback();
    const finish = () => {
      onComplete?.();
    };
    if (msg?.audioBase64) {
      const audio = new Audio(`data:${msg.audioMime || 'audio/wav'};base64,${msg.audioBase64}`);
      activeAudioRef.current = audio;
      audio.onended = () => {
        activeAudioRef.current = null;
        finish();
      };
      audio.onerror = () => {
        activeAudioRef.current = null;
        speakWithBrowserTts(msg.text, finish);
      };
      audio.play().catch(() => {
        activeAudioRef.current = null;
        speakWithBrowserTts(msg.text, finish);
      });
      return;
    }
    speakWithBrowserTts(msg?.text, finish);
  }

  function stopChatGeneration() {
    if (chatAbortRef.current) {
      chatAbortRef.current.abort();
      chatAbortRef.current = null;
    }
  }

  function scheduleNextLiveTalkTurn(delayMs = 350) {
    if (!liveTalkActiveRef.current) return;
    if (liveTalkRestartTimerRef.current) clearTimeout(liveTalkRestartTimerRef.current);
    liveTalkRestartTimerRef.current = setTimeout(() => {
      if (liveTalkActiveRef.current) {
        void startLiveTalkListening();
      }
    }, delayMs);
  }

  function interruptLiveTalk() {
    if (!liveTalkActiveRef.current) return;
    stopActivePlayback();
    if (chatAbortRef.current) {
      chatAbortRef.current.abort();
      chatAbortRef.current = null;
    }
    setSending(false);
    setStreamStatus('');
    setStreamingText('');
    scheduleNextLiveTalkTurn(180);
  }

  async function sendChatMessage(customText = null, options = {}) {
    const textToSend = String(customText ?? inputText).trim();
    if (!textToSend || !selectedChannelId || sending) return;
    const fromLiveTalk = Boolean(options?.fromLiveTalk);

    setError('');
    setInputText('');
    setStreamStatus('Connecting to AI Manager…');
    setStreamingText('');
    if (fromLiveTalk) setLiveTalkPhase('thinking');
    const optimisticUser = {
      id: `temp-${Date.now()}`,
      role: 'user',
      text: textToSend,
      actions: [],
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUser]);
    setSending(true);

    const ac = new AbortController();
    chatAbortRef.current = ac;
    let partialAccum = '';

    try {
      const res = await streamApi(
        '/agent/chat/stream',
        {
          method: 'POST',
          signal: ac.signal,
          body: JSON.stringify({
            channel_id: Number(selectedChannelId),
            message: textToSend,
            speak_reply: speakReply || fromLiveTalk,
            allow_live_publish: allowLivePublish,
            allow_auto_approve: agentAutoApprove,
          }),
        },
        (ev) => {
          if (ev?.type === 'status' || ev?.type === 'step') {
            setStreamStatus(ev.message || 'Working…');
          } else if (ev?.type === 'text_delta' && ev.delta) {
            partialAccum += ev.delta;
            setStreamingText(partialAccum);
          }
        },
      );

      if (!res) {
        if (fromLiveTalk && liveTalkActiveRef.current) scheduleNextLiveTalkTurn(350);
        return;
      }

      const agentMsg = {
        ...(res.agent_message || {}),
        role: 'agent',
        text: res.reply || res.agent_message?.text || partialAccum || '',
        actions: res.actions || res.agent_message?.actions || [],
        analytics: res.analytics || res.agent_message?.analytics || null,
        audioBase64: res.audio_base64 || null,
        audioMime: res.audio_mime || 'audio/wav',
        created_at: res.agent_message?.created_at || new Date().toISOString(),
      };

      setMessages((prev) => [
        ...prev.filter((m) => m.id !== optimisticUser.id),
        res.user_message || optimisticUser,
        agentMsg,
      ]);

      if (res.analytics) {
        setLiveAnalytics({ metrics: res.analytics, fetched_at: new Date().toISOString(), metric_source: 'AI Live Check' });
      }
      if (fromLiveTalk && liveTalkActiveRef.current) {
        setLiveTalkPhase('speaking');
        playAgentAudio(agentMsg, () => {
          if (liveTalkActiveRef.current) {
            scheduleNextLiveTalkTurn(350);
          }
        });
      } else if (speakReply) {
        playAgentAudio(agentMsg);
      }
      await load();
    } catch (err) {
      if (err?.name === 'AbortError' || ac.signal.aborted) {
        if (partialAccum.trim()) {
          setMessages((prev) => [
            ...prev,
            {
              id: `stopped-${Date.now()}`,
              role: 'agent',
              text: `${partialAccum.trim()}\n\n[Generation stopped by user]`,
              actions: [],
              created_at: new Date().toISOString(),
            },
          ]);
        } else {
          showToast('AI Manager generation stopped.');
        }
      } else {
        setMessages((prev) => prev.filter((m) => m.id !== optimisticUser.id));
        setInputText(textToSend);
        setError(err.message);
        if (fromLiveTalk && liveTalkActiveRef.current) {
          stopLiveTalk();
        }
      }
    } finally {
      chatAbortRef.current = null;
      setSending(false);
      setStreamStatus('');
      setStreamingText('');
    }
  }

  function startBrowserSpeechFallback() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      setError('Microphone recording or browser speech recognition is not supported in this browser.');
      return;
    }
    const recognition = new SpeechRec();
    recognition.lang = selectedChannel?.language === 'Hindi' ? 'hi-IN' : 'en-US';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognitionRef.current = recognition;
    setIsRecording(true);
    setRecSeconds(0);
    recTimerRef.current = setInterval(() => setRecSeconds((s) => s + 1), 1000);

    recognition.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript || '';
      if (transcript.trim()) {
        setInputText((prev) => (prev ? `${prev} ${transcript.trim()}` : transcript.trim()));
      }
    };
    recognition.onerror = () => {
      setIsRecording(false);
      clearInterval(recTimerRef.current);
    };
    recognition.onend = () => {
      setIsRecording(false);
      clearInterval(recTimerRef.current);
    };
    recognition.start();
  }

  async function toggleVoiceRecording() {
    if (isRecording) {
      if (recognitionRef.current) {
        recognitionRef.current.stop();
        recognitionRef.current = null;
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      setIsRecording(false);
      clearInterval(recTimerRef.current);
      return;
    }

    setError('');
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined' || !settings.gemini_configured) {
      startBrowserSpeechFallback();
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = pickSupportedAudioMime();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      audioChunksRef.current = [];
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 300) return;

        setIsTranscribing(true);
        try {
          const form = new FormData();
          form.append('file', blob, 'voice-command.webm');
          const res = await api('/agent/transcribe', {
            method: 'POST',
            body: form,
          });
          if (res?.text) {
            await sendChatMessage(res.text);
          } else {
            showToast('No speech detected — try speaking closer to your mic.');
          }
        } catch (err) {
          setError(err.message);
        } finally {
          setIsTranscribing(false);
        }
      };

      recorder.start();
      setIsRecording(true);
      setRecSeconds(0);
      recTimerRef.current = setInterval(() => setRecSeconds((s) => s + 1), 1000);
    } catch {
      startBrowserSpeechFallback();
    }
  }

  async function startLiveTalkListening() {
    if (!liveTalkActiveRef.current) return;
    cleanupVadResources();
    stopActivePlayback();
    setError('');

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      stopLiveTalk();
      setError('Hands-free Live Talk requires microphone access and MediaRecorder support in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!liveTalkActiveRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      activeMicStreamRef.current = stream;
      const mimeType = pickSupportedAudioMime();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      audioChunksRef.current = [];
      mediaRecorderRef.current = recorder;

      let heardSpeech = false;
      let speechStartedAt = 0;
      let lastSpeechAt = 0;

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        vadCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        const data = new Uint8Array(analyser.fftSize);

        const tickVad = () => {
          if (!liveTalkActiveRef.current || mediaRecorderRef.current !== recorder || recorder.state === 'inactive') {
            return;
          }
          analyser.getByteTimeDomainData(data);
          let sumSq = 0;
          for (let i = 0; i < data.length; i += 1) {
            const v = (data[i] - 128) / 128;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / data.length);
          const now = Date.now();
          if (rms > 0.028) {
            if (!heardSpeech) {
              heardSpeech = true;
              speechStartedAt = now;
            }
            lastSpeechAt = now;
          } else if (heardSpeech && now - lastSpeechAt >= 1350 && now - speechStartedAt >= 750) {
            if (recorder.state !== 'inactive') recorder.stop();
            return;
          }
          vadRafRef.current = requestAnimationFrame(tickVad);
        };
        vadRafRef.current = requestAnimationFrame(tickVad);
      }

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        cleanupVadResources();
        if (recTimerRef.current) {
          clearInterval(recTimerRef.current);
          recTimerRef.current = null;
        }
        stream.getTracks().forEach((t) => t.stop());
        if (activeMicStreamRef.current === stream) activeMicStreamRef.current = null;
        setIsRecording(false);

        if (!liveTalkActiveRef.current) return;
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 350 || !heardSpeech) {
          liveTalkSilentTurnsRef.current += 1;
          if (liveTalkSilentTurnsRef.current >= 3) {
            stopLiveTalk();
            showToast('Live Talk ended after 3 silent turns. Click Live Talk whenever you are ready.');
            return;
          }
          scheduleNextLiveTalkTurn(450);
          return;
        }

        liveTalkSilentTurnsRef.current = 0;
        setIsTranscribing(true);
        setLiveTalkPhase('transcribing');
        try {
          const form = new FormData();
          form.append('file', blob, 'live-talk-turn.webm');
          const res = await api('/agent/transcribe', {
            method: 'POST',
            body: form,
          });
          setIsTranscribing(false);
          if (!liveTalkActiveRef.current) return;
          if (res?.text?.trim()) {
            await sendChatMessage(res.text.trim(), { fromLiveTalk: true });
          } else {
            scheduleNextLiveTalkTurn(450);
          }
        } catch (err) {
          setIsTranscribing(false);
          setError(err.message);
          stopLiveTalk();
        }
      };

      recorder.start();
      setIsRecording(true);
      setRecSeconds(0);
      setLiveTalkPhase('listening');
      recTimerRef.current = setInterval(() => setRecSeconds((s) => s + 1), 1000);
      vadMaxTimerRef.current = setTimeout(() => {
        if (mediaRecorderRef.current === recorder && recorder.state !== 'inactive') {
          recorder.stop();
        }
      }, 22000);
    } catch {
      stopLiveTalk();
      setError('Microphone permission denied. Allow mic access to start Live Talk.');
    }
  }

  function toggleLiveTalk() {
    if (liveTalkActiveRef.current) {
      stopLiveTalk();
      showToast('Live Talk ended.');
      return;
    }
    if (!selectedChannelId) return;
    if (!settings?.gemini_configured) {
      setError('Live Talk voice transcription requires Gemini to be configured on the server.');
      return;
    }
    liveTalkActiveRef.current = true;
    liveTalkSilentTurnsRef.current = 0;
    setSpeakReply(true);
    setLiveTalkActive(true);
    setLiveTalkPhase('listening');
    void startLiveTalkListening();
  }

  async function clearChatHistory() {
    if (!selectedChannelId) return;
    await act(async () => {
      await api(`/agent/chat?channel_id=${selectedChannelId}`, { method: 'DELETE' });
      setMessages([]);
    }, 'Chat history cleared');
  }

  async function fetchChannelAnalyticsPanel() {
    if (!selectedChannelId) return;
    setLoadingAnalytics(true);
    try {
      const report = await api(`/analytics/${selectedChannelId}?days=28`);
      setLiveAnalytics(report);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingAnalytics(false);
    }
  }

  async function saveAutoPilotPolicy(e) {
    e.preventDefault();
    if (!selectedChannelId) return;
    await act(async () => {
      if ((agentEnabled || agentAutoPublish) && !settings?.automation_enabled) {
        await api('/settings', {
          method: 'PATCH',
          body: JSON.stringify({ automation_enabled: true, confirm_automation: true }),
        });
      }
      return api(`/channels/${selectedChannelId}/agent-policy`, {
        method: 'PATCH',
        body: JSON.stringify({
          agent_enabled: agentEnabled,
          agent_auto_approve: agentAutoApprove,
          automation_mode: agentAutoPublish ? 'auto' : 'manual',
          agent_goal: agentGoal.trim(),
        }),
      });
    }, 'Auto-pilot preferences saved');
  }

  const quickCommands = [
    'Full production status across all channels',
    'Show pending review queue',
    'Show failed jobs and how to fix them',
    'Run daily workflow now',
    'Check network & resume waiting queue',
    'Check my channel analytics and suggest what to post next',
    'Turn Test Mode ON',
    'Pause all automation',
  ];

  if (!channels.length) {
    return (
      <section className="panel">
        <Empty
          icon={Bot}
          title="Add a channel before talking to your AI Manager"
          body="Create your YouTube or Instagram profile first so your AI Manager knows which channel to manage."
          actionLabel="Go to Channels"
          action={onOpenChannels}
        />
      </section>
    );
  }

  return (
    <div className="chat-layout">
      <section className="chat-panel">
        <div className="chat-toolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <select
              className="chat-channel-select"
              value={selectedChannelId}
              onChange={(e) => setSelectedChannelId(e.target.value)}
            >
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.platform === 'youtube' ? 'YouTube' : 'Instagram'})
                </option>
              ))}
            </select>
            <label className="checkbox-row">
              <input type="checkbox" checked={speakReply} onChange={(e) => setSpeakReply(e.target.checked)} />
              <span>Voice replies</span>
            </label>
            <label
              className="checkbox-row"
              title="Lets the AI Manager upload or schedule ready videos directly when Test Mode is turned off"
            >
              <input
                type="checkbox"
                checked={allowLivePublish}
                onChange={(e) => setAllowLivePublish(e.target.checked)}
              />
              <span>Allow AI live upload</span>
            </label>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`button sm ${liveTalkActive ? 'danger' : 'primary'}`}
              disabled={loadingChat}
              onClick={toggleLiveTalk}
            >
              <Radio size={14} /> {liveTalkActive ? 'End Live Talk' : 'Live Talk'}
            </button>
            <button
              type="button"
              className="button secondary sm"
              disabled={loadingChat || sending || messages.length === 0}
              onClick={clearChatHistory}
            >
              Clear Chat
            </button>
          </div>
        </div>

        {liveTalkActive && (
          <div className="live-talk-banner" role="status" aria-live="polite">
            <div className="live-talk-status">
              <span className={`live-talk-dot ${liveTalkPhase}`} />
              <span>
                {liveTalkPhase === 'listening' && `Listening… (${formatDurationClock(recSeconds)}) — pause briefly to send`}
                {liveTalkPhase === 'transcribing' && 'Transcribing your voice…'}
                {liveTalkPhase === 'thinking' && (streamStatus || 'Acting on your studio & replying…')}
                {liveTalkPhase === 'speaking' && 'Speaking reply…'}
                {liveTalkPhase === 'idle' && 'Live Talk ready'}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {(liveTalkPhase === 'speaking' || liveTalkPhase === 'thinking') && (
                <button type="button" className="button secondary sm" onClick={interruptLiveTalk}>
                  <Mic size={13} /> Interrupt
                </button>
              )}
              <button type="button" className="button secondary sm" onClick={stopLiveTalk}>
                <X size={13} /> End
              </button>
            </div>
          </div>
        )}

        <div className="chat-stream">
          {loadingChat ? (
            <div className="loading">
              <LoaderCircle size={18} className="spin" /> Loading conversation…
            </div>
          ) : messages.length === 0 ? (
            <div className="empty" style={{ margin: 'auto' }}>
              <div className="empty-icon">
                <MessageSquare size={20} />
              </div>
              <b>Hi! I’m your Live Full-Studio AI Manager</b>
              <p>
                Click <strong>Live Talk</strong> for hands-free voice conversation, press <strong>Talk</strong> for a quick voice note, or type below. I can check all channels, manage the review queue, retry/cancel jobs, run daily workflows, toggle Test Mode, check network connectivity, pull analytics, and write/render videos.
              </p>
            </div>
          ) : (
            messages.map((m, idx) => (
              <div key={m.id || idx} className={`chat-msg ${m.role === 'user' ? 'user' : 'agent'}`}>
                <div className="chat-msg-meta">
                  <b>{m.role === 'user' ? 'You' : 'AI Manager'}</b>
                  <span>{m.created_at ? new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}</span>
                </div>
                <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>

                {m.actions?.length > 0 && (
                  <div className="chat-actions-done">
                    <b>Completed:</b>
                    {m.actions.map((a, aIdx) => (
                      <span key={aIdx}>• {a}</span>
                    ))}
                  </div>
                )}

                {m.role === 'agent' && (
                  <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 2 }}>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => playAgentAudio(m)}
                    >
                      <Volume2 size={14} /> Listen
                    </button>
                    {m.actions?.some((x) => x.toLowerCase().includes('draft') || x.toLowerCase().includes('render')) && (
                      <button type="button" className="text-button" onClick={onOpenCampaigns}>
                        View on Campaigns <ArrowUpRight size={13} />
                      </button>
                    )}
                    {m.actions?.some((x) => x.toLowerCase().includes('publish') || x.toLowerCase().includes('schedul')) && (
                      <button type="button" className="text-button" onClick={onOpenUpload}>
                        Open Upload Queue <ArrowUpRight size={13} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))
          )}

          {(sending || isTranscribing) && (
            <div className="chat-msg agent">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <LoaderCircle size={15} className="spin" />
                  <span>{isTranscribing ? 'Listening to your voice message…' : streamStatus || 'Working on your channel…'}</span>
                </div>
                {sending && (
                  <button type="button" className="stop-gen-btn" onClick={stopChatGeneration}>
                    <Square size={12} /> Stop
                  </button>
                )}
              </div>
              {streamingText && <div style={{ whiteSpace: 'pre-wrap' }}>{streamingText}</div>}
            </div>
          )}
          <div ref={chatEndRef} />
        </div>

        <form
          className="chat-composer"
          onSubmit={(e) => {
            e.preventDefault();
            sendChatMessage();
          }}
        >
          <div className="chat-quick-prompts">
            {quickCommands.map((cmd) => (
              <button
                key={cmd}
                type="button"
                className="quick-prompt-btn"
                disabled={sending || isTranscribing}
                onClick={() => sendChatMessage(cmd)}
              >
                {cmd}
              </button>
            ))}
          </div>

          <div className="chat-input-row">
            <button
              type="button"
              className={`mic-btn ${isRecording ? 'recording' : ''}`}
              disabled={sending || isTranscribing}
              onClick={toggleVoiceRecording}
            >
              {isRecording ? (
                <>
                  <Square size={14} /> Stop ({formatDurationClock(recSeconds)})
                </>
              ) : (
                <>
                  <Mic size={15} /> Talk
                </>
              )}
            </button>
            <textarea
              className="chat-textarea"
              rows={3}
              value={inputText}
              disabled={sending || isTranscribing}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (inputText.trim() && !sending && !isTranscribing) {
                    void sendChatMessage();
                  }
                }
              }}
              placeholder={`Message ${selectedChannel?.name}’s AI Manager… (Enter to send, Shift+Enter for new line)`}
            />
            {sending ? (
              <button
                type="button"
                className="stop-gen-btn"
                onClick={stopChatGeneration}
              >
                <Square size={14} /> Stop
              </button>
            ) : (
              <button
                type="submit"
                className="button primary"
                disabled={!inputText.trim() || isTranscribing}
              >
                <Send size={15} /> Send
              </button>
            )}
          </div>
        </form>
      </section>

      <div style={{ display: 'grid', gap: 16 }}>
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Channel Status &amp; Analytics</h2>
              <p>Live snapshot used when publishing by performance.</p>
            </div>
            <button
              type="button"
              className="button secondary sm"
              disabled={loadingAnalytics || !selectedChannelId}
              onClick={fetchChannelAnalyticsPanel}
            >
              <BarChart3 size={14} /> {loadingAnalytics ? 'Loading…' : 'Check Analytics'}
            </button>
          </div>

          {selectedChannel && (
            <div className="checklist" style={{ marginTop: 12 }}>
              <div className="checklist-item">
                <span>Platform Connection</span>
                <span className={`status-text ${selectedChannel.connected ? 'ok' : 'warn'}`}>
                  {selectedChannel.connected ? `Connected (${selectedChannel.account_label || 'OAuth'})` : 'Not connected'}
                </span>
              </div>
              <div className="checklist-item">
                <span>Upload Safety Mode</span>
                <button
                  type="button"
                  className="button secondary sm"
                  disabled={busy}
                  onClick={() =>
                    act(
                      () =>
                        api('/settings', {
                          method: 'PATCH',
                          body: JSON.stringify({ simulation_mode: !settings.simulation_mode }),
                        }),
                      settings.simulation_mode ? 'Live uploads enabled' : 'Test mode enabled',
                    )
                  }
                >
                  {settings.simulation_mode ? 'Test Mode ON (Switch to Live)' : 'Live Upload ON'}
                </button>
              </div>
              <div className="checklist-item">
                <span>AI Voiceover</span>
                <span className="status-text info">
                  {settings.tts_provider === 'gemini' ? `Active (${settings.tts_voice || 'Kore'})` : 'Off'}
                </span>
              </div>
            </div>
          )}

          {liveAnalytics?.unavailable_reason && (
            <div className="callout" style={{ marginTop: 12 }}>
              <AlertTriangle size={15} />
              <span>{liveAnalytics.unavailable_reason}</span>
            </div>
          )}

          {liveAnalytics?.metrics && (
            <div className="analytics-grid">
              {Object.entries(liveAnalytics.metrics)
                .filter(([k]) => k !== 'note')
                .slice(0, 6)
                .map(([k, v]) => (
                  <div className="analytics-tile" key={k}>
                    <small>{k.replaceAll('_', ' ')}</small>
                    <b>{v ?? '—'}</b>
                  </div>
                ))}
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Background Auto-Pilot</h2>
              <p>Let your AI manager research, script, render, approve, and schedule videos automatically.</p>
            </div>
          </div>

          {!settings.automation_enabled && (
            <div className="callout" style={{ marginTop: 10, justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <span>Global Background Automation is currently paused.</span>
              <button
                type="button"
                className="button primary sm"
                disabled={busy}
                onClick={() =>
                  act(
                    () => api('/settings', { method: 'PATCH', body: JSON.stringify({ automation_enabled: true, confirm_automation: true }) }),
                    'Global background automation enabled',
                  )
                }
              >
                Enable Global Automation
              </button>
            </div>
          )}

          <form className="checklist" style={{ marginTop: 12 }} onSubmit={saveAutoPilotPolicy}>
            <label className="checkbox-row">
              <input type="checkbox" checked={agentEnabled} onChange={(e) => setAgentEnabled(e.target.checked)} />
              <span>Strictly follow daily plan: filter topics &amp; render only best script per open slot</span>
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={agentAutoApprove}
                onChange={(e) => setAgentAutoApprove(e.target.checked)}
              />
              <span>Auto-approve scripts backed by verified stories</span>
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={agentAutoPublish}
                onChange={(e) => setAgentAutoPublish(e.target.checked)}
              />
              <span>Auto-schedule &amp; upload ready videos in posting hours</span>
            </label>
            {agentAutoPublish && settings.simulation_mode && (
              <div className="meta-line" style={{ color: '#b45309' }}>
                Note: Test Mode is ON above — switch to Live Upload ON when you want scheduled videos to actually upload.
              </div>
            )}
            <label>
              Channel focus instruction
              <input
                value={agentGoal}
                maxLength={400}
                onChange={(e) => setAgentGoal(e.target.value)}
                placeholder="e.g. Share clear 35s practical tips for beginners"
              />
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="submit" className="button secondary" disabled={busy}>
                Save Preferences
              </button>
              <button
                type="button"
                className="button primary"
                disabled={busy}
                onClick={() =>
                  act(
                    () =>
                      api('/agent/run', {
                        method: 'POST',
                        body: JSON.stringify({
                          channel_id: Number(selectedChannelId),
                          goal: agentGoal.trim() || undefined,
                          allow_auto_approve: agentAutoApprove,
                        }),
                      }),
                    'AI Manager ran a full channel check',
                  )
                }
              >
                <Sparkles size={14} /> Run One Cycle
              </button>
            </div>
          </form>

          {agentRuns.filter((r) => String(r.channel_id) === selectedChannelId).length > 0 && (
            <div style={{ marginTop: 14, display: 'grid', gap: 8 }}>
              <div className="meta-line">
                <b>Recent Background Cycles</b>
              </div>
              {agentRuns
                .filter((r) => String(r.channel_id) === selectedChannelId)
                .slice(0, 3)
                .map((run) => (
                  <div className="checklist-item" key={run.id} style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', gap: 8 }}>
                      <b>{new Date(run.created_at).toLocaleString()}</b>
                      <span className={`status-text ${run.status === 'completed' ? 'ok' : run.status === 'failed' ? 'err' : 'info'}`}>
                        {run.status}
                      </span>
                    </div>
                    {run.summary && <div className="meta-line">{run.summary}</div>}
                    {run.error && <div className="meta-line" style={{ color: 'var(--err-text)' }}>{run.error}</div>}
                  </div>
                ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/* ============================================================================
   3. CHANNELS & INSIGHTS (YOUR CHANNELS + ANALYTICS & TOPIC DISCOVERY)
   ============================================================================ */

function ChannelsAndInsightsPage({
  subtab,
  setSubtab,
  channels,
  niches,
  trends,
  settings,
  trainingProfiles = [],
  act,
  busy,
  setError,
  setNotice,
  load,
  syncStateRef,
  onDraftFromTrend,
  onCampaignQueued,
}) {
  return (
    <>
      <div className="subtabs">
        <button
          type="button"
          className={`subtab ${subtab === 'channels' ? 'active' : ''}`}
          onClick={() => setSubtab('channels')}
        >
          Your Channels ({channels.length})
        </button>
        <button
          type="button"
          className={`subtab ${subtab === 'insights' ? 'active' : ''}`}
          onClick={() => setSubtab('insights')}
        >
          Analytics &amp; Topic Ideas
        </button>
      </div>

      {subtab === 'channels' ? (
        <ChannelManagerSection
          channels={channels}
          niches={niches}
          settings={settings}
          trainingProfiles={trainingProfiles}
          act={act}
          busy={busy}
          setError={setError}
          setNotice={setNotice}
          load={load}
          syncStateRef={syncStateRef}
        />
      ) : (
        <div style={{ display: 'grid', gap: 18 }}>
          <AnalyticsSection channels={channels} setError={setError} />
          <TopicDiscoverySection
            trends={trends}
            niches={niches}
            channels={channels}
            settings={settings}
            act={act}
            busy={busy}
            setNotice={setNotice}
            onDraftFromTrend={onDraftFromTrend}
            onCampaignQueued={onCampaignQueued}
          />
        </div>
      )}
    </>
  );
}

function ChannelManagerSection({ channels, niches, settings, trainingProfiles = [], act, busy, setError, setNotice, load, syncStateRef }) {
  const [name, setName] = useState('');
  const [platform, setPlatform] = useState('youtube');
  const [niche, setNiche] = useState('');
  const [language, setLanguage] = useState('English');
  const [contentKind, setContentKind] = useState('Educational Explainer');
  const [contentBrief, setContentBrief] = useState('');
  const [trainingProfileId, setTrainingProfileId] = useState('');
  const [timezone, setTimezone] = useState(settings?.timezone || 'Asia/Kolkata');
  const [windowStart, setWindowStart] = useState('09:00');
  const [windowEnd, setWindowEnd] = useState('21:00');
  const [scheduleTimerTime, setScheduleTimerTime] = useState('');
  const [postsPerDay, setPostsPerDay] = useState(1);
  const [contentFormat, setContentFormat] = useState('short');
  const [defaultPrivacyStatus, setDefaultPrivacyStatus] = useState('public');
  const [executionPreference, setExecutionPreference] = useState('cloud');
  const [enableAutoPilotOnCreate, setEnableAutoPilotOnCreate] = useState(true);
  const [fbAppIdInput, setFbAppIdInput] = useState(settings?.meta_fb_app_id || '');
  const [fbConfigIdInput, setFbConfigIdInput] = useState(settings?.meta_fb_config_id || '');
  const [fbSdkBusy, setFbSdkBusy] = useState(false);

  useEffect(() => {
    if (settings?.timezone) setTimezone(settings.timezone);
  }, [settings?.timezone]);

  useEffect(() => {
    setFbAppIdInput(settings?.meta_fb_app_id || '');
  }, [settings?.meta_fb_app_id]);

  useEffect(() => {
    setFbConfigIdInput(settings?.meta_fb_config_id || '');
  }, [settings?.meta_fb_config_id]);

  useEffect(() => {
    if (niches.length && !niche) {
      setNiche(String(niches.find((n) => n.name === 'Technology')?.id || niches[0].id));
    }
  }, [niches, niche]);

  useEffect(() => {
    const onMessage = (event) => {
      let originOk = event.origin === window.location.origin;
      if (!originOk) {
        try {
          const parsed = new URL(event.origin);
          originOk =
            parsed.protocol === window.location.protocol &&
            (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
            parsed.hostname === window.location.hostname;
        } catch {
          originOk = false;
        }
      }
      if (!originOk) return;
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        setNotice(event.data.message || 'Channel connected');
        load();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        setError(event.data.message || 'Channel connection failed');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  async function submit(e) {
    e.preventDefault();
    await act(async () => {
      if (enableAutoPilotOnCreate && !settings?.automation_enabled) {
        await api('/settings', {
          method: 'PATCH',
          body: JSON.stringify({ automation_enabled: true, confirm_automation: true }),
        });
      }
      return api('/channels', {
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
          schedule_timer_time: scheduleTimerTime.trim(),
          posts_per_day: Number(postsPerDay),
          content_format: contentFormat,
          default_privacy_status: defaultPrivacyStatus,
          execution_preference: executionPreference,
          training_profile_id: trainingProfileId ? Number(trainingProfileId) : null,
          automation_mode: enableAutoPilotOnCreate ? 'auto' : 'manual',
          agent_enabled: enableAutoPilotOnCreate,
          agent_auto_approve: enableAutoPilotOnCreate,
        }),
      });
    }, 'Channel added');
    setName('');
    setContentBrief('');
    setScheduleTimerTime('');
    setTrainingProfileId('');
  }

  async function startOAuthPopup(channel, method = 'instagram') {
    setError('');
    try {
      const origin = encodeURIComponent(window.location.origin);
      const methodQuery = channel.platform === 'instagram' && method === 'facebook' ? '&method=facebook' : '';
      const data = await api(`/oauth/${channel.platform}/start?channel_id=${channel.id}&origin=${origin}${methodQuery}`);
      const popup = window.open(data.auth_url, `${channel.platform}_oauth`, 'width=600,height=720');
      if (!popup) {
        setError('Your browser blocked the sign-in popup window. Allow popups for this site and try again.');
      }
    } catch (err) {
      setError(err.message);
    }
  }

  function loadFacebookSdk(appId, version = 'v23.0') {
    return new Promise((resolve, reject) => {
      const initSdk = () => {
        try {
          window.FB.init({
            appId,
            cookie: true,
            xfbml: false,
            version,
          });
          resolve(window.FB);
        } catch (err) {
          reject(err);
        }
      };

      if (window.FB && typeof window.FB.init === 'function' && typeof window.FB.login === 'function') {
        initSdk();
        return;
      }

      const timeout = window.setTimeout(() => {
        reject(new Error('Timed out loading Facebook JS SDK (connect.facebook.net). Check popup or script blockers and try again.'));
      }, 10000);

      window.fbAsyncInit = () => {
        window.clearTimeout(timeout);
        initSdk();
      };

      const existing = document.getElementById('facebook-jssdk');
      if (!existing) {
        const script = document.createElement('script');
        script.id = 'facebook-jssdk';
        script.async = true;
        script.defer = true;
        script.crossOrigin = 'anonymous';
        script.src = 'https://connect.facebook.net/en_US/sdk.js';
        script.onerror = () => {
          window.clearTimeout(timeout);
          reject(new Error('Failed to load Facebook JS SDK (connect.facebook.net). Disable script blockers and try again.'));
        };
        document.body.appendChild(script);
      }
    });
  }

  async function startFacebookSdkLogin(channel) {
    setError('');
    const effectiveAppId = (fbAppIdInput || settings?.meta_fb_app_id || '').trim();
    const effectiveConfigId = (fbConfigIdInput || settings?.meta_fb_config_id || '').trim();
    const apiVersion = settings?.meta_api_version || 'v23.0';
    if (!effectiveAppId) {
      setError('Enter and save your numeric Facebook App ID in Developer Setup below first.');
      return;
    }
    if (!effectiveConfigId) {
      setError('Enter and save your Facebook Login Config ID (config_id) in Developer Setup below first.');
      return;
    }

    setFbSdkBusy(true);
    try {
      const FB = await loadFacebookSdk(effectiveAppId, apiVersion);
      const authResponse = await new Promise((resolve, reject) => {
        // Note: Meta JS SDK requires a non-async function passed directly to FB.login.
        FB.login(
          (resp) => {
            if (resp && resp.authResponse && (resp.authResponse.code || resp.authResponse.accessToken)) {
              resolve(resp.authResponse);
              return;
            }
            reject(
              new Error(
                `Facebook Login did not complete. Add ${window.location.hostname} under Meta App -> Facebook Login for Business -> Allowed Domains for the JavaScript SDK, then approve your Instagram/Page asset.`,
              ),
            );
          },
          {
            config_id: effectiveConfigId,
            response_type: 'code',
            override_default_response_type: true,
            extras: {
              setup: {},
              featureType: '',
              sessionInfoVersion: '3',
            },
          },
        );
      });

      await act(
        () =>
          api('/oauth/instagram/facebook-sdk-complete', {
            method: 'POST',
            body: JSON.stringify({
              channel_id: channel.id,
              code: authResponse.code || undefined,
              access_token: authResponse.accessToken || undefined,
              app_id: effectiveAppId,
            }),
          }),
        `Connected ${channel.name} via Facebook SDK (${apiVersion})`,
      );
    } catch (err) {
      setError(err.message || 'Facebook SDK connection failed');
    } finally {
      setFbSdkBusy(false);
    }
  }

  function copyUri(uri, label) {
    if (!uri) return;
    navigator.clipboard?.writeText(uri).then(
      () => setNotice(`${label} copied`),
      () => setError(`Copy manually: ${uri}`),
    );
  }

  const youtubeRedirectUri = settings.youtube_redirect_uri || `${window.location.origin}/api/oauth/youtube/callback`;
  const metaRedirectUri = settings.meta_redirect_uri || `${window.location.origin}/api/oauth/instagram/callback`;
  const jsSdkDomain = window.location.hostname;
  const privacyPolicyUrl = `${window.location.origin}/privacy`;
  const termsUrl = `${window.location.origin}/terms`;
  const dataDeletionUrl = `${window.location.origin}/data-deletion`;

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <form className="panel" onSubmit={submit}>
        <div className="panel-header">
          <div>
            <h2>Add a New Channel</h2>
            <p>Each channel keeps its own topic focus, language, posting schedule, and platform sign-in.</p>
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
            Topic category
            <select value={niche} onChange={(e) => setNiche(e.target.value)}>
              {niches.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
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
            Video style
            <select value={contentKind} onChange={(e) => setContentKind(e.target.value)}>
              {CONTENT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <label>
            What should this channel talk about?
            <input
              value={contentBrief}
              onChange={(e) => setContentBrief(e.target.value)}
              placeholder="e.g. Simple AI tips for everyday creators"
            />
          </label>
          <label>
            Timezone
            <select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
              {buildTimezoneList(timezone).map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </label>
          <label>
            Schedule Timer &amp; Daily Posting Hours
            <div className="inline-schedule-row">
              <input type="time" value={windowStart} onChange={(e) => setWindowStart(e.target.value)} title="Window start" />
              <input type="time" value={windowEnd} onChange={(e) => setWindowEnd(e.target.value)} title="Window end" />
              <input
                type="time"
                value={scheduleTimerTime}
                onChange={(e) => setScheduleTimerTime(e.target.value)}
                title="Optional daily trigger timer (HH:MM)"
              />
              <input
                type="number"
                className="posts-per-day-input"
                min={1}
                max={20}
                value={postsPerDay}
                onChange={(e) => setPostsPerDay(e.target.value)}
              />
            </div>
          </label>
          <label>
            Trained AI &amp; Character Profile
            <select value={trainingProfileId} onChange={(e) => setTrainingProfileId(e.target.value)}>
              <option value="">Use Studio Default</option>
              {trainingProfiles.map((tp) => (
                <option key={tp.id} value={tp.id}>
                  {tp.name} ({tp.character_design?.characterName || 'Alex'})
                </option>
              ))}
            </select>
          </label>
          <label>
            Default Video Format
            <select value={contentFormat} onChange={(e) => setContentFormat(e.target.value)}>
              <option value="short">YouTube Shorts / Reels (9:16)</option>
              <option value="long_video">Long-Form YouTube (16:9)</option>
              <option value="storyteller">Episodic Storyteller Series</option>
            </select>
          </label>
          <label>
            Default Auto-Publish Privacy
            <select value={defaultPrivacyStatus} onChange={(e) => setDefaultPrivacyStatus(e.target.value)}>
              <option value="public">Public (Autonomous Publishing)</option>
              <option value="unlisted">Unlisted</option>
              <option value="private">Private (Safety Hold)</option>
            </select>
          </label>
          <label>
            Execution Target
            <select value={executionPreference} onChange={(e) => setExecutionPreference(e.target.value)}>
              <option value="cloud">Cloud Run Automatic (Gemini + Cloud FFmpeg)</option>
              <option value="auto">Auto (Local Worker if online, else Cloud)</option>
              <option value="local_worker">Queue for Windows RTX 3060 Worker</option>
            </select>
          </label>
        </div>
        <label className="checkbox-row" style={{ marginTop: 10, marginBottom: 4 }}>
          <input
            type="checkbox"
            checked={enableAutoPilotOnCreate}
            onChange={(e) => setEnableAutoPilotOnCreate(e.target.checked)}
          />
          <span>Turn on Independent Auto-Pilot for this channel (auto-draft, render, approve &amp; schedule)</span>
        </label>
        <div className="form-bottom">
          <span className="muted">Connect safely via official OAuth — passwords are never stored.</span>
          <button type="submit" className="button primary" disabled={busy || !name || !niche}>
            <Plus size={15} /> Add Channel
          </button>
        </div>
      </form>

      {channels.length > 0 && (
        <div className="channels-grid">
          {channels.map((c) => {
            const oauthConfigured =
              c.platform === 'youtube' ? settings.google_oauth_configured : settings.meta_oauth_configured;
            const metaStatus = c.platform === 'instagram' ? settings.meta_oauth_status : null;
            const oauthReady =
              c.platform === 'youtube'
                ? Boolean(oauthConfigured)
                : Boolean(oauthConfigured && (metaStatus ? metaStatus.app_id_valid : true));
            return (
              <article className="channel-card" key={c.id}>
                <div className="channel-card-top">
                  <div className={`channel-logo ${c.platform}`}>{c.platform === 'youtube' ? '▶' : '◎'}</div>
                  <span className={`status-text ${c.connected ? 'ok' : 'warn'}`}>
                    {c.connected ? `Connected · ${c.account_label || c.account_id}` : 'Not connected'}
                  </span>
                </div>
                <div>
                  <h3>{c.name}</h3>
                  <div className="meta-line">
                    {c.platform === 'youtube' ? 'YouTube' : 'Instagram'} ·{' '}
                    {niches.find((n) => n.id === c.niche_id)?.name || 'General'} · {c.language}
                  </div>
                  {c.content_kind && <div className="meta-line">Style: {c.content_kind}</div>}
                </div>

                {c.last_error && (
                  <div className="error-banner" style={{ margin: 0 }}>
                    <AlertTriangle size={14} />
                    <span>{c.last_error}</span>
                  </div>
                )}

                {c.platform === 'instagram' && !c.connected && (!metaStatus?.fb_sdk_ready || !metaStatus?.fb_secret_configured) && (
                  <div className="callout" style={{ margin: 0, fontSize: 12 }}>
                    <AlertTriangle size={14} />
                    <span>
                      {!metaStatus?.fb_sdk_ready
                        ? 'Save your Facebook App ID and Login Config ID in Developer Setup below.'
                        : 'Add META_APP_SECRET in AI Studio Secrets to complete Instagram authorization.'}
                    </span>
                  </div>
                )}

                <div className="channel-kpis">
                  <div>
                    <small>Posting Hours</small>
                    <b>
                      {c.publish_window_start}–{c.publish_window_end}
                    </b>
                  </div>
                  <div>
                    <small>Daily Limit</small>
                    <b>{c.posts_per_day}/day</b>
                  </div>
                  <div>
                    <small>Timezone</small>
                    <b>{c.timezone}</b>
                  </div>
                </div>

                {trainingProfiles.length > 0 && (
                  <label style={{ fontSize: 12 }}>
                    Assigned AI Character &amp; Training Profile
                    <select
                      value={c.training_profile_id || ''}
                      disabled={busy}
                      onChange={(e) =>
                        act(
                          () =>
                            api(`/channels/${c.id}`, {
                              method: 'PATCH',
                              body: JSON.stringify({
                                training_profile_id: e.target.value ? Number(e.target.value) : null,
                              }),
                            }),
                          `Updated trained character profile for ${c.name}`,
                        )
                      }
                    >
                      <option value="">Use Global Default</option>
                      {trainingProfiles.map((tp) => (
                        <option key={tp.id} value={tp.id}>
                          {tp.name} ({tp.character_design?.characterName || 'Alex'})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <div className="form-grid" style={{ margin: '4px 0' }}>
                  <label style={{ fontSize: 12 }}>
                    Format
                    <select
                      value={c.content_format || 'short'}
                      disabled={busy}
                      onChange={(e) =>
                        act(
                          () => api(`/channels/${c.id}`, { method: 'PATCH', body: JSON.stringify({ content_format: e.target.value }) }),
                          `Updated format for ${c.name}`,
                        )
                      }
                    >
                      <option value="short">Shorts (9:16)</option>
                      <option value="long_video">Long-Form (16:9)</option>
                      <option value="storyteller">Storyteller Series</option>
                    </select>
                  </label>
                  <label style={{ fontSize: 12 }}>
                    Privacy
                    <select
                      value={c.default_privacy_status || 'private'}
                      disabled={busy}
                      onChange={(e) =>
                        act(
                          () =>
                            api(`/channels/${c.id}`, {
                              method: 'PATCH',
                              body: JSON.stringify({ default_privacy_status: e.target.value }),
                            }),
                          `Default privacy updated for ${c.name}`,
                        )
                      }
                    >
                      <option value="public">Public</option>
                      <option value="unlisted">Unlisted</option>
                      <option value="private">Private</option>
                    </select>
                  </label>
                  <label style={{ fontSize: 12 }}>
                    Render Target
                    <select
                      value={c.execution_preference || 'cloud'}
                      disabled={busy}
                      onChange={(e) =>
                        act(
                          () =>
                            api(`/channels/${c.id}`, {
                              method: 'PATCH',
                              body: JSON.stringify({ execution_preference: e.target.value }),
                            }),
                          `Execution preference updated for ${c.name}`,
                        )
                      }
                    >
                      <option value="cloud">Cloud Automatic</option>
                      <option value="auto">Auto</option>
                      <option value="local_worker">RTX Worker</option>
                    </select>
                  </label>
                  <label style={{ fontSize: 12 }}>
                    Timezone
                    <select
                      value={c.timezone || settings?.timezone || 'Asia/Kolkata'}
                      disabled={busy}
                      onChange={(e) =>
                        act(
                          () =>
                            api(`/channels/${c.id}`, {
                              method: 'PATCH',
                              body: JSON.stringify({ timezone: e.target.value }),
                            }),
                          `Timezone set to ${e.target.value} for ${c.name}`,
                        )
                      }
                    >
                      {buildTimezoneList(c.timezone, settings?.timezone).map((tz) => (
                        <option key={tz} value={tz}>
                          {tz}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ fontSize: 12 }}>
                    Daily Schedule Timer
                    <input
                      type="time"
                      value={c.schedule_timer_time || ''}
                      disabled={busy}
                      onChange={(e) =>
                        act(
                          () =>
                            api(`/channels/${c.id}`, {
                              method: 'PATCH',
                              body: JSON.stringify({ schedule_timer_time: e.target.value }),
                            }),
                          e.target.value
                            ? `Schedule timer set to ${e.target.value} (${c.timezone || 'UTC'})`
                            : `Cleared daily timer for ${c.name}`,
                        )
                      }
                    />
                  </label>
                </div>

                <div className="draft-actions">
                  {c.platform === 'instagram' ? (
                    <button
                      type="button"
                      className="button primary sm"
                      disabled={
                        busy ||
                        fbSdkBusy ||
                        !(metaStatus ? metaStatus.fb_sdk_ready : Boolean(fbAppIdInput.trim() && fbConfigIdInput.trim()))
                      }
                      onClick={() => startFacebookSdkLogin(c)}
                      title={
                        !(metaStatus ? metaStatus.fb_sdk_ready : Boolean(fbAppIdInput.trim() && fbConfigIdInput.trim()))
                          ? 'Save your Facebook App ID and Facebook Login Config ID in Developer Setup below'
                          : `Connect Instagram via Meta Facebook Login (${settings.meta_api_version || 'v23.0'})`
                      }
                    >
                      {fbSdkBusy ? 'Connecting...' : c.connected ? 'Reconnect' : 'Connect Account'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="button primary sm"
                      disabled={busy || !oauthReady}
                      onClick={() => startOAuthPopup(c)}
                    >
                      {c.connected ? 'Reconnect' : 'Connect Account'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="button secondary sm"
                    disabled={busy}
                    onClick={() =>
                      act(async () => {
                        const turnOn = !(c.agent_enabled && c.automation_mode === 'auto');
                        if (turnOn && !settings?.automation_enabled) {
                          await api('/settings', {
                            method: 'PATCH',
                            body: JSON.stringify({ automation_enabled: true, confirm_automation: true }),
                          });
                        }
                        return api(`/channels/${c.id}/agent-policy`, {
                          method: 'PATCH',
                          body: JSON.stringify({
                            agent_enabled: turnOn,
                            agent_auto_approve: turnOn,
                            automation_mode: turnOn ? 'auto' : 'manual',
                          }),
                        });
                      }, c.agent_enabled && c.automation_mode === 'auto' ? `${c.name} switched to Manual` : `${c.name} Auto-Pilot enabled`)
                    }
                  >
                    <Bot size={13} /> {c.agent_enabled && c.automation_mode === 'auto' ? 'Auto-Pilot: ON' : 'Enable Auto-Pilot'}
                  </button>
                  {c.connected && (
                    <button
                      type="button"
                      className="button secondary sm"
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
      )}

      <details className="panel" open={channels.some((c) => c.platform === 'instagram' && !c.connected)}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
          Developer Setup: OAuth &amp; Meta App Configuration
        </summary>
        <div className="checklist" style={{ marginTop: 12 }}>
          <div className="checklist-item">
            <span>
              <b>YouTube Callback:</b> <code>{youtubeRedirectUri}</code>
            </span>
            <button type="button" className="button secondary sm" onClick={() => copyUri(youtubeRedirectUri, 'YouTube redirect URL')}>
              <Copy size={13} /> Copy
            </button>
          </div>
          <div className="checklist-item">
            <span>
              <b>Instagram / FB Redirect URI:</b> <code>{metaRedirectUri}</code>
            </span>
            <button type="button" className="button secondary sm" onClick={() => copyUri(metaRedirectUri, 'Instagram redirect URL')}>
              <Copy size={13} /> Copy
            </button>
          </div>
          <div className="checklist-item">
            <span>
              <b>Allowed JS SDK Domain:</b> <code>{jsSdkDomain}</code>
            </span>
            <button type="button" className="button secondary sm" onClick={() => copyUri(jsSdkDomain, 'Allowed JS SDK Domain')}>
              <Copy size={13} /> Copy
            </button>
          </div>
          <div className="checklist-item">
            <span>
              <b>Meta Privacy Policy URL:</b> <code>{privacyPolicyUrl}</code>
            </span>
            <button type="button" className="button secondary sm" onClick={() => copyUri(privacyPolicyUrl, 'Privacy Policy URL')}>
              <Copy size={13} /> Copy
            </button>
          </div>
          <div className="checklist-item">
            <span>
              <b>Terms / Data Deletion URL:</b> <code>{termsUrl}</code> · <code>{dataDeletionUrl}</code>
            </span>
            <button type="button" className="button secondary sm" onClick={() => copyUri(dataDeletionUrl, 'Data Deletion URL')}>
              <Copy size={13} /> Copy
            </button>
          </div>
          <div className="checklist-item" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span>
              <b>Facebook App ID (<code>app_id</code>) &amp; Login Config ID (<code>config_id</code>):</b>
            </span>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="text"
                inputMode="numeric"
                placeholder="App ID (e.g. 2182826355974603)"
                value={fbAppIdInput}
                onChange={(e) => setFbAppIdInput(e.target.value)}
                style={{ width: 210 }}
              />
              <input
                type="text"
                inputMode="numeric"
                placeholder="Config ID (e.g. 2580070375825742)"
                value={fbConfigIdInput}
                onChange={(e) => setFbConfigIdInput(e.target.value)}
                style={{ width: 210 }}
              />
              <button
                type="button"
                className="button secondary sm"
                disabled={busy}
                onClick={() =>
                  act(
                    () =>
                      api('/settings', {
                        method: 'PATCH',
                        body: JSON.stringify({
                          meta_fb_app_id: fbAppIdInput.trim(),
                          meta_fb_config_id: fbConfigIdInput.trim(),
                        }),
                      }),
                    `Saved Meta App ID (${fbAppIdInput.trim() || 'cleared'}) & Config ID (${fbConfigIdInput.trim() || 'cleared'})`,
                  )
                }
              >
                Save FB Settings
              </button>
            </div>
          </div>
        </div>
      </details>
    </div>
  );
}

function AnalyticsSection({ channels, setError }) {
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
    setError?.('');
    try {
      const data = await api(`/analytics/${selectedId}?days=${days}`);
      setReport(data);
    } catch (err) {
      setError?.(err?.message || 'Could not load channel analytics.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2>Channel Performance</h2>
          <p>Real metrics pulled directly from your connected YouTube or Instagram account.</p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <select value={selectedId} onChange={(e) => setSelectedId(e.target.value)} style={{ width: 'auto', minWidth: 180 }}>
            <option value="">Choose channel</option>
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.platform})
              </option>
            ))}
          </select>
          <select value={days} onChange={(e) => setDays(Number(e.target.value))} style={{ width: 'auto' }}>
            <option value={7}>Last 7 days</option>
            <option value={28}>Last 28 days</option>
            <option value={90}>Last 90 days</option>
          </select>
          <button type="button" className="button primary" disabled={!selectedId || loading} onClick={fetchReport}>
            <RefreshCw size={14} className={loading ? 'spin' : ''} /> Load Analytics
          </button>
        </div>
      </div>

      {report ? (
        <div style={{ marginTop: 12 }}>
          <div className="meta-line">
            Source: {report.metric_source} · Range: {report.time_range} · Updated: {new Date(report.fetched_at).toLocaleString()}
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
                  <b>{v ?? '—'}</b>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <Empty
          icon={BarChart3}
          title="Check how your channel is performing"
          body="Select a connected channel and click Load Analytics to see views, watch time, and engagement."
        />
      )}
    </section>
  );
}

function TopicDiscoverySection({ trends, niches, channels, settings, act, busy, setNotice, onDraftFromTrend, onCampaignQueued }) {
  const [niche, setNiche] = useState('');
  const [topicQuery, setTopicQuery] = useState('');
  const [feedUrl, setFeedUrl] = useState('');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [selectedIds, setSelectedIds] = useState([]);
  const [showBatchForm, setShowBatchForm] = useState(false);

  const [batchChannelId, setBatchChannelId] = useState('');
  const [batchKind, setBatchKind] = useState('News Breakdown');
  const [batchFormat, setBatchFormat] = useState('short');
  const [batchDurationSeconds, setBatchDurationSeconds] = useState(35);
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
      const chFmt = channels[0].content_format === 'long_video' || channels[0].content_format === 'long_form' ? 'long_video' : 'short';
      setBatchFormat(chFmt);
      setBatchDurationSeconds(chFmt === 'long_video' ? Math.max(180, Number(channels[0].duration_seconds || 480)) : Math.min(180, Number(channels[0].duration_seconds || 35)));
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

  function handleBatchFormatChange(nextFmt) {
    setBatchFormat(nextFmt);
    if (nextFmt === 'long_video') {
      setBatchDurationSeconds((prev) => (Number(prev) < 180 ? 480 : Math.min(7200, Number(prev))));
    } else {
      setBatchDurationSeconds((prev) => (Number(prev) > 180 ? 35 : Math.max(10, Number(prev))));
    }
  }

  async function runBatchReview(reviewStatus) {
    if (!selectedIds.length) return;
    await act(async () => {
      const res = await api('/trends/review-batch', {
        method: 'POST',
        body: JSON.stringify({ trend_ids: selectedIds, review_status: reviewStatus }),
      });
      setNotice(`Marked ${res.updated} story idea(s) as ${reviewStatus}.`);
      if (reviewStatus === 'approved') {
        setShowBatchForm(true);
      }
    });
  }

  async function submitBatchFromSources(e) {
    e.preventDefault();
    if (!selectedIds.length || !batchChannelId) return;
    const targetCh = channels.find((c) => String(c.id) === String(batchChannelId));
    const queued = await act(async () => {
      const res = await api('/trends/create-batch', {
        method: 'POST',
        body: JSON.stringify({
          channel_id: Number(batchChannelId),
          trend_ids: selectedIds,
          content_kind: batchKind,
          content_format: batchFormat,
          duration_seconds: Number(batchDurationSeconds),
          timezone: targetCh?.timezone || settings?.timezone || undefined,
          audience: batchAudience,
          cta: batchCta,
          angle: batchAngle,
          rolling_window_days: Number(batchRollingDays),
          auto_render: batchAutoRender,
        }),
      });
      setShowBatchForm(false);
      setSelectedIds([]);
      setNotice(`Launched ${batchFormat === 'long_video' ? 'Long Video' : 'Shorts'} campaign with ${res.total_planned} videos across ${res.waves.length} wave(s).`);
      return res;
    });
    if (queued?.batch_id) {
      onCampaignQueued?.(queued.batch_id);
    }
  }

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2>Find Trending Stories</h2>
          <p>Fetch verified news &amp; RSS articles, check the ones you like, and turn them into a rolling video campaign.</p>
        </div>
      </div>

      <div className="form-grid-discovery">
        <label>
          Topic category
          <select value={niche} onChange={(e) => setNiche(e.target.value)}>
            <option value="">Choose category</option>
            {niches.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Optional search angle
          <input
            value={topicQuery}
            onChange={(e) => setTopicQuery(e.target.value)}
            placeholder="e.g. AI tools for small business"
          />
        </label>
        <label>
          Optional RSS link
          <input
            value={feedUrl}
            onChange={(e) => setFeedUrl(e.target.value)}
            placeholder="https://example.com/feed.xml"
          />
        </label>
        <button
          type="button"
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
            }, 'Found fresh story ideas')
          }
        >
          <RefreshCw size={15} /> Find Stories
        </button>
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
        <input
          className="story-filter-input"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter stories…"
        />
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ width: 'auto' }}>
          <option value="all">All stories</option>
          <option value="pending">Waiting review</option>
          <option value="approved">Approved</option>
          <option value="rejected">Skipped</option>
        </select>
        <button
          type="button"
          className="button secondary sm"
          disabled={filtered.length === 0}
          onClick={() => setSelectedIds(filtered.slice(0, 30).map((t) => t.id))}
        >
          Select Visible ({Math.min(30, filtered.length)})
        </button>
        {selectedIds.length > 0 && (
          <>
            <button type="button" className="button secondary sm" onClick={() => setSelectedIds([])}>
              Clear ({selectedIds.length})
            </button>
            <button type="button" className="button secondary sm" disabled={busy} onClick={() => runBatchReview('approved')}>
              Approve Selected ({selectedIds.length})
            </button>
            <button type="button" className="button secondary sm" disabled={busy} onClick={() => runBatchReview('rejected')}>
              Skip Selected
            </button>
            {channels.length > 0 && (
              <button type="button" className="button primary sm" disabled={busy} onClick={() => setShowBatchForm((v) => !v)}>
                <Sparkles size={14} /> Launch Campaign ({selectedIds.length})
              </button>
            )}
          </>
        )}
      </div>

      {showBatchForm && selectedIds.length > 0 && channels.length > 0 && (
        <form className="draft-detail-box" style={{ marginBottom: 16 }} onSubmit={submitBatchFromSources}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <b>Turn {selectedIds.length} Selected Story Ideas into a Campaign</b>
            <button type="button" className="delete-link" onClick={() => setShowBatchForm(false)}>
              Close
            </button>
          </div>
          <div className="form-grid" style={{ margin: '8px 0' }}>
            <label>
              Channel
              <select value={batchChannelId} onChange={(e) => setBatchChannelId(e.target.value)} required>
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.platform})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Content plan format
              <select value={batchFormat} onChange={(e) => handleBatchFormatChange(e.target.value)}>
                <option value="short">Shorts / Reels (9:16 Vertical · 10–180s)</option>
                <option value="long_video">Long Video (16:9 Widescreen · up to 40 min)</option>
              </select>
            </label>
            <label>
              Target duration (seconds)
              <input
                type="number"
                min={10}
                max={batchFormat === 'long_video' ? 7200 : 180}
                value={batchDurationSeconds}
                onChange={(e) => setBatchDurationSeconds(e.target.value)}
              />
            </label>
            <label>
              Video style
              <select value={batchKind} onChange={(e) => setBatchKind(e.target.value)}>
                {CONTENT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Who is watching?
              <input value={batchAudience} onChange={(e) => setBatchAudience(e.target.value)} />
            </label>
            <label>
              Ending call-to-action
              <input value={batchCta} onChange={(e) => setBatchCta(e.target.value)} />
            </label>
            <label>
              Specific focus
              <input value={batchAngle} onChange={(e) => setBatchAngle(e.target.value)} placeholder="Optional viewer question" />
            </label>
            <label>
              Wave size
              <select value={batchRollingDays} onChange={(e) => setBatchRollingDays(Number(e.target.value))}>
                <option value={3}>3 days per wave (refills after 2 days)</option>
                <option value={2}>2 days per wave</option>
                <option value={5}>5 days per wave</option>
              </select>
            </label>
          </div>
          <div className="form-bottom">
            <label className="checkbox-row">
              <input type="checkbox" checked={batchAutoRender} onChange={(e) => setBatchAutoRender(e.target.checked)} />
              <span>Automatically render videos with voiceover &amp; captions</span>
            </label>
            <button type="submit" className="button primary" disabled={busy}>
              <Sparkles size={14} /> Start Campaign ({selectedIds.length} Videos)
            </button>
          </div>
        </form>
      )}

      {filtered.length ? (
        <div>
          {filtered.map((t) => {
            const isSelected = selectedIds.includes(t.id);
            return (
              <div className="trend-row" key={t.id}>
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => toggleSelect(t.id)}
                  style={{ width: 16, height: 16, marginTop: 4 }}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                    <b>{t.source_title || t.topic}</b>
                    <span
                      className={`status-text ${
                        t.review_status === 'approved' ? 'ok' : t.review_status === 'rejected' ? 'err' : 'info'
                      }`}
                    >
                      {t.review_status === 'approved'
                        ? 'Approved'
                        : t.review_status === 'rejected'
                          ? 'Skipped'
                          : 'Waiting review'}
                    </span>
                  </div>
                  {(t.summary || t.verification_note) && (
                    <div className="meta-line">{t.summary || t.verification_note}</div>
                  )}
                  <div className="meta-line">
                    {t.publisher || 'Publisher'} · {t.verified ? 'Verified link' : 'Unverified'} ·{' '}
                    {t.published_at ? new Date(t.published_at).toLocaleDateString() : 'Recent'}
                  </div>
                  <div className="draft-actions" style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className="button secondary sm"
                      disabled={busy}
                      onClick={() =>
                        act(
                          () => api(`/trends/${t.id}/review`, { method: 'PATCH', body: JSON.stringify({ review_status: 'approved' }) }),
                          'Story approved',
                        )
                      }
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className="button secondary sm"
                      disabled={busy}
                      onClick={() =>
                        act(
                          () => api(`/trends/${t.id}/review`, { method: 'PATCH', body: JSON.stringify({ review_status: 'rejected' }) }),
                          'Story skipped',
                        )
                      }
                    >
                      Skip
                    </button>
                    {channels.length > 0 && t.review_status !== 'rejected' && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() =>
                          onDraftFromTrend({
                            id: String(t.id),
                            topic: t.source_title || t.topic,
                            channelId: t.channel_id ? String(t.channel_id) : '',
                          })
                        }
                      >
                        Create Video from Story <ArrowUpRight size={13} />
                      </button>
                    )}
                    <a className="source-link" href={t.source_url} target="_blank" rel="noreferrer">
                      Read Source <ArrowUpRight size={13} />
                    </a>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <Empty
          icon={FlaskConical}
          title="No story ideas yet"
          body="Choose a category above and click Find Stories to gather fresh verified topics."
        />
      )}
    </section>
  );
}

/* ============================================================================
   4. VIDEO STUDIO & UPLOAD (CREATE + PLAN WAVES + REVIEW + CAPTIONS + UPLOAD)
   ============================================================================ */

function VideoStudioPage({
  subtab,
  setSubtab,
  channels,
  trends,
  drafts,
  assets,
  jobs,
  published,
  dashboard,
  settings,
  templates = [],
  trainingProfiles = [],
  firebaseUser,
  preselectedTrend,
  onClearPreselectedTrend,
  focusedDraftId,
  onClearFocusedDraft,
  onCampaignStarted,
  onOpenChannels,
  onOpenTraining,
  onDownloadSrt,
  onWipeVideos,
  act,
  busy,
  setError,
  showToast,
}) {
  const [confirmWipeOpen, setConfirmWipeOpen] = useState(false);

  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
        <div className="subtabs" style={{ marginBottom: 0 }}>
          <button
            type="button"
            className={`subtab ${subtab === 'create' ? 'active' : ''}`}
            onClick={() => setSubtab('create')}
          >
            Shorts &amp; Wave Campaigns
          </button>
          <button
            type="button"
            className={`subtab ${subtab === 'longform' ? 'active' : ''}`}
            onClick={() => setSubtab('longform')}
          >
            Long-Form 16:9 &amp; Storyteller
          </button>
          <button
            type="button"
            className={`subtab ${subtab === 'review' ? 'active' : ''}`}
            onClick={() => setSubtab('review')}
          >
            Review, Quality &amp; Upload ({drafts.length})
          </button>
        </div>

        {drafts.length > 0 && onWipeVideos && (
          <button
            type="button"
            className="button danger-soft sm"
            disabled={busy}
            onClick={() => setConfirmWipeOpen((v) => !v)}
          >
            <Trash2 size={14} /> Wipe Videos &amp; Scripts
          </button>
        )}
      </div>

      {confirmWipeOpen && (
        <div className="panel" style={{ marginBottom: 16, borderColor: 'var(--err-border)', background: 'var(--err-bg)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <div>
              <b style={{ color: 'var(--err-text)' }}>Wipe all current renders, queue jobs &amp; scripts</b>
              <div className="meta-line">Stops active video renders and clears scripts while keeping your channels and AI settings intact.</div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="danger-btn"
                disabled={busy}
                onClick={async () => {
                  await onWipeVideos();
                  setConfirmWipeOpen(false);
                }}
              >
                Confirm Wipe
              </button>
              <button type="button" className="button secondary" onClick={() => setConfirmWipeOpen(false)}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {subtab === 'create' ? (
        <CreateAndPlanSection
          channels={channels}
          trends={trends}
          assets={assets}
          settings={settings}
          templates={templates}
          trainingProfiles={trainingProfiles}
          preselectedTrend={preselectedTrend}
          onClearPreselectedTrend={onClearPreselectedTrend}
          onCampaignStarted={onCampaignStarted}
          onOpenChannels={onOpenChannels}
          onOpenTraining={onOpenTraining}
          act={act}
          busy={busy}
          setError={setError}
          showToast={showToast}
        />
      ) : subtab === 'longform' ? (
        <LongFormAndSeriesSection
          channels={channels}
          templates={templates}
          settings={settings}
          onOpenChannels={onOpenChannels}
          onDraftCreated={() => setSubtab('review')}
          act={act}
          busy={busy}
          showToast={showToast}
        />
      ) : (
        <ReviewAndUploadSection
          channels={channels}
          drafts={drafts}
          jobs={jobs}
          published={published}
          dashboard={dashboard}
          settings={settings}
          trainingProfiles={trainingProfiles}
          firebaseUser={firebaseUser}
          focusedDraftId={focusedDraftId}
          onClearFocusedDraft={onClearFocusedDraft}
          onOpenChannels={onOpenChannels}
          onDownloadSrt={onDownloadSrt}
          act={act}
          busy={busy}
          setError={setError}
          showToast={showToast}
        />
      )}
    </>
  );
}

function CreateAndPlanSection({
  channels,
  trends,
  assets,
  settings,
  trainingProfiles = [],
  preselectedTrend,
  onClearPreselectedTrend,
  onCampaignStarted,
  onOpenChannels,
  onOpenTraining,
  act,
  busy,
  setError,
  showToast,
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
  const [rights, setRights] = useState('user_owned');
  const [includeNarration, setIncludeNarration] = useState(true);
  const [subtitleStyle, setSubtitleStyle] = useState('Bold');
  const [presenterMode, setPresenterMode] = useState(settings.presenter_mode || 'auto');
  const [selectedTrainingId, setSelectedTrainingId] = useState('');
  const [ttsEffect, setTtsEffect] = useState(settings.tts_effect || 'studio');

  const [contentKind, setContentKind] = useState('Educational Explainer');
  const [contentFormat, setContentFormat] = useState('short');
  const [audience, setAudience] = useState('General viewers & beginners');
  const [cta, setCta] = useState('Subscribe & comment your thoughts');
  const [angle, setAngle] = useState('');

  // Multi-day wave planner
  const [planDays, setPlanDays] = useState(30);
  const [planPostsPerDay, setPlanPostsPerDay] = useState(1);
  const [planRollingWindowDays, setPlanRollingWindowDays] = useState(3);
  const [planContentKind, setPlanContentKind] = useState('Educational Explainer');
  const [planFormat, setPlanFormat] = useState('short');
  const [planDurationSeconds, setPlanDurationSeconds] = useState(35);
  const [planBrief, setPlanBrief] = useState('');
  const [planAutoResearch, setPlanAutoResearch] = useState(true);
  const [planAutoRender, setPlanAutoRender] = useState(true);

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
      const chFmt = channels[0].content_format === 'long_video' || channels[0].content_format === 'long_form' ? 'long_video' : 'short';
      setContentFormat(chFmt);
      setPlanFormat(chFmt);
      if (chFmt === 'long_video') {
        const dur = Math.max(180, Number(channels[0].duration_seconds || 480));
        setDurationSeconds(dur);
        setPlanDurationSeconds(dur);
      }
    }
  }, [channels, channelId]);

  function handleSingleFormatChange(nextFmt) {
    setContentFormat(nextFmt);
    if (nextFmt === 'long_video') {
      setDurationSeconds((prev) => (Number(prev) < 180 ? 480 : Math.min(7200, Number(prev))));
    } else if (nextFmt === 'storyteller') {
      setDurationSeconds((prev) => Math.max(30, Math.min(300, Number(prev) || 60)));
    } else {
      setDurationSeconds((prev) => (Number(prev) > 180 ? 35 : Math.max(10, Number(prev))));
    }
  }

  function handlePlanFormatChange(nextFmt) {
    setPlanFormat(nextFmt);
    if (nextFmt === 'long_video') {
      setPlanDurationSeconds((prev) => (Number(prev) < 180 ? 480 : Math.min(7200, Number(prev))));
    } else {
      setPlanDurationSeconds((prev) => (Number(prev) > 180 ? 35 : Math.max(10, Number(prev))));
    }
  }

  useEffect(() => {
    if (preselectedTrend) {
      if (preselectedTrend.channelId) setChannelId(preselectedTrend.channelId);
      if (preselectedTrend.id) setTrendId(preselectedTrend.id);
      if (preselectedTrend.topic) setTopic(preselectedTrend.topic);
      onClearPreselectedTrend?.();
    }
  }, [preselectedTrend]);

  useEffect(() => {
    (async () => {
      setModelError('');
      try {
        const res = await api(`/ai/models?provider=${encodeURIComponent(provider)}`);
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
    })();
  }, [provider, settings.free_tier_only, settings.ollama_url]);

  async function submitSingleVideo(e, autoRenderAfter = false) {
    if (e) e.preventDefault();
    const res = await act(
      async () => {
        const created = await api('/content/generate', {
          method: 'POST',
          body: JSON.stringify({
            channel_id: Number(channelId),
            trend_id: trendId ? Number(trendId) : null,
            topic,
            content_kind: contentKind,
            content_format: contentFormat,
            audience,
            cta,
            angle,
            language,
            tone,
            duration_seconds: Number(durationSeconds),
            presenter_mode: presenterMode,
            training_profile_id: selectedTrainingId ? Number(selectedTrainingId) : undefined,
            provider,
            model: selectedModel || undefined,
          }),
        });
        if (autoRenderAfter && created?.id) {
          return api(`/content/${created.id}/render`, {
            method: 'POST',
            body: JSON.stringify({
              include_narration: includeNarration,
              subtitle_style: subtitleStyle,
              presenter_mode: presenterMode,
              tts_effect: ttsEffect,
              training_profile_id: selectedTrainingId ? Number(selectedTrainingId) : undefined,
              async: true,
            }),
          });
        }
        return created;
      },
      autoRenderAfter ? 'Video started — track progress on your Campaigns board' : 'Script created',
    );
    setTopic('');
    if (res) {
      onCampaignStarted?.(res.batch_id || (res.content_id ? `single-${res.content_id}` : `single-${res.id}`));
    }
  }

  async function submitWaveCampaign(e) {
    e.preventDefault();
    const selectedCh = channels.find((c) => String(c.id) === String(channelId));
    const planned = await act(async () => {
      const res = await api(`/channels/${channelId}/plan-month`, {
        method: 'POST',
        body: JSON.stringify({
          days: Number(planDays),
          posts_per_day: Number(planPostsPerDay),
          rolling_window_days: Number(planRollingWindowDays),
          wave_lead_days: 1,
          content_kind: planContentKind,
          content_format: planFormat,
          content_brief: planBrief,
          timezone: selectedCh?.timezone || settings?.timezone || undefined,
          audience,
          cta,
          angle,
          language,
          tone,
          duration_seconds: Number(planDurationSeconds),
          subtitle_style: subtitleStyle,
          presenter_mode: presenterMode,
          training_profile_id: selectedTrainingId ? Number(selectedTrainingId) : undefined,
          auto_research: planAutoResearch,
          auto_render: planAutoRender,
          include_narration: includeNarration,
          provider,
          model: selectedModel || undefined,
        }),
      });
      showToast(`Campaign queued (${res.total_planned} ${planFormat === 'long_video' ? 'long videos' : 'shorts'} across ${res.waves.length} waves).`);
      return res;
    });
    if (planned?.batch_id) {
      onCampaignStarted?.(planned.batch_id);
    }
  }

  const approvedTrends = trends.filter((t) => t.review_status !== 'rejected');

  if (!channels.length) {
    return (
      <section className="panel">
        <Empty
          icon={Clapperboard}
          title="Add a channel first"
          body="Create your YouTube or Instagram channel profile before creating videos."
          actionLabel="Add Channel"
          action={onOpenChannels}
        />
      </section>
    );
  }

  return (
    <div className="two-col">
      <form className="panel" onSubmit={(e) => submitSingleVideo(e, false)}>
        <div className="panel-header">
          <div>
            <h2>Create a Single Video</h2>
            <p>Answer a few quick questions and let AI write the script, voiceover, synced scenes, and captions.</p>
          </div>
        </div>

        <div className="form-grid">
          <label>
            Channel
            <select required value={channelId} onChange={(e) => setChannelId(e.target.value)}>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.platform})
                </option>
              ))}
            </select>
          </label>
          <label>
            Story idea (optional)
            <select
              value={trendId}
              onChange={(e) => {
                setTrendId(e.target.value);
                const found = approvedTrends.find((t) => String(t.id) === e.target.value);
                if (found && !topic) setTopic(found.source_title || found.topic);
              }}
            >
              <option value="">Write my own topic below</option>
              {approvedTrends.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.source_title || t.topic}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label style={{ marginBottom: 12 }}>
          What is this video about?
          <input
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            minLength={3}
            required
            placeholder="e.g. 3 free AI tools that save 5 hours every week"
          />
        </label>

        <div className="form-grid">
          <label>
            Content plan / Video format
            <select value={contentFormat} onChange={(e) => handleSingleFormatChange(e.target.value)}>
              <option value="short">Shorts / Reels (9:16 Vertical · 10–180s)</option>
              <option value="long_video">Long Video (16:9 Widescreen · up to 40 min)</option>
              <option value="storyteller">Storyteller Deep Dive</option>
            </select>
          </label>
          <label>
            Video style
            <select value={contentKind} onChange={(e) => setContentKind(e.target.value)}>
              {CONTENT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <label>
            Target audience
            <input value={audience} onChange={(e) => setAudience(e.target.value)} />
          </label>
          <label>
            Viewer question / angle
            <input value={angle} onChange={(e) => setAngle(e.target.value)} placeholder="e.g. Practical guide for beginners" />
          </label>
          <label>
            Ending call-to-action
            <input value={cta} onChange={(e) => setCta(e.target.value)} />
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
            Duration (seconds{contentFormat === 'long_video' ? ' · up to 7200s / 120m' : ''})
            <input
              type="number"
              min={10}
              max={contentFormat === 'long_video' ? 7200 : contentFormat === 'storyteller' ? 300 : 180}
              value={durationSeconds}
              onChange={(e) => setDurationSeconds(e.target.value)}
            />
          </label>
          <label>
            Captions style
            <select value={subtitleStyle} onChange={(e) => setSubtitleStyle(e.target.value)}>
              <option value="Bold">Clean bold outline (Recommended)</option>
              <option value="High Contrast">High contrast strong outline</option>
              <option value="Minimal">Minimal clean</option>
              <option value="None">No burned-in captions (.srt only)</option>
            </select>
          </label>
          <label>
            Voiceover speaker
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
                  `Voiceover set to ${e.target.value}`,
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
          <label>
            Voiceover mastering effect
            <select
              value={ttsEffect}
              disabled={busy || !includeNarration}
              onChange={(e) => {
                const nextEffect = e.target.value;
                setTtsEffect(nextEffect);
                void act(
                  () =>
                    api('/settings', {
                      method: 'PATCH',
                      body: JSON.stringify({ tts_effect: nextEffect }),
                    }),
                  'Voiceover mastering preset updated',
                );
              }}
            >
              {TTS_EFFECT_OPTIONS.map((fx) => (
                <option key={fx.id} value={fx.id}>
                  {fx.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Video presenter visuals
            <select value={presenterMode} onChange={(e) => setPresenterMode(e.target.value)}>
              {PRESENTER_MODE_OPTIONS.map((pm) => (
                <option key={pm.id} value={pm.id}>
                  {pm.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            AI character &amp; style profile
            <select value={selectedTrainingId} onChange={(e) => setSelectedTrainingId(e.target.value)}>
              <option value="">Use Channel / Studio Default</option>
              {trainingProfiles.map((tp) => (
                <option key={tp.id} value={tp.id}>
                  {tp.name} ({tp.character_design?.characterName || 'Alex'})
                </option>
              ))}
            </select>
          </label>
          <label>
            AI Provider
            <select value={provider} onChange={(e) => setProvider(e.target.value)}>
              <option value="gemini">Google Gemini (Free Tier)</option>
              <option value="ollama">Local Ollama</option>
            </select>
          </label>
          <label>
            AI Model
            {models.length > 0 ? (
              <select value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)}>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                  </option>
                ))}
              </select>
            ) : (
              <input value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)} placeholder="Default model" />
            )}
          </label>
        </div>

        <div className="helper-hint" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span>
            When a scene needs real-world visuals, ContentOS searches verified photos. When explaining steps, facts, or numbers (or in <b>Animated Character Always</b> mode), your animated explainer character presents on stage—no random AI shapes or distracting wave bars.
          </span>
          {onOpenTraining && (
            <button type="button" className="button secondary sm" onClick={onOpenTraining}>
              <Palette size={13} /> Customize Character &amp; Train AI
            </button>
          )}
        </div>

        <VoiceoverCheckerWidget
          defaultVoice={settings.tts_voice || 'Kore'}
          defaultEffect={ttsEffect}
          compact
        />

        {modelError && (
          <div className="error-banner" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <AlertTriangle size={14} />
              <span>{modelError}</span>
            </div>
            {provider === 'ollama' && (
              <button
                type="button"
                className="button secondary sm"
                onClick={() => {
                  setProvider('gemini');
                  setModelError('');
                }}
              >
                Use Free Google Gemini Instead
              </button>
            )}
          </div>
        )}

        <label className="checkbox-row" style={{ marginBottom: 14 }}>
          <input type="checkbox" checked={includeNarration} onChange={(e) => setIncludeNarration(e.target.checked)} />
          <span>Add natural AI voiceover + synced scene images during render</span>
        </label>

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button type="submit" className="button secondary" style={{ flex: 1 }} disabled={!channelId || !topic || busy}>
            Save Script Only
          </button>
          <button
            type="button"
            className="button primary"
            style={{ flex: 1 }}
            disabled={!channelId || !topic || busy}
            onClick={() => submitSingleVideo(null, true)}
          >
            <Video size={15} /> Create &amp; Render Video
          </button>
        </div>
      </form>

      <div style={{ display: 'grid', gap: 16 }}>
        <form className="panel" onSubmit={submitWaveCampaign}>
          <div className="panel-header">
            <div>
              <h2>Plan Multi-Day Wave Campaign</h2>
              <p>Creates upcoming 3 days of videos first, then refills the next 3-day wave after 2 days.</p>
            </div>
          </div>

          <div className="form-grid">
            <label>
              Content plan / Video format
              <select value={planFormat} onChange={(e) => handlePlanFormatChange(e.target.value)}>
                <option value="short">Shorts / Reels (9:16 Vertical)</option>
                <option value="long_video">Long Video (16:9 Widescreen · up to 40 min)</option>
              </select>
            </label>
            <label>
              Target duration per video (sec)
              <input
                type="number"
                min={10}
                max={planFormat === 'long_video' ? 7200 : 180}
                value={planDurationSeconds}
                onChange={(e) => setPlanDurationSeconds(e.target.value)}
              />
            </label>
            <label>
              Video style
              <select value={planContentKind} onChange={(e) => setPlanContentKind(e.target.value)}>
                {CONTENT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Total schedule length
              <select value={planDays} onChange={(e) => setPlanDays(Number(e.target.value))}>
                <option value={7}>7 days (1 Week)</option>
                <option value={14}>14 days (2 Weeks)</option>
                <option value={30}>30 days (1 Month rolling waves)</option>
              </select>
            </label>
            <label>
              Days generated per wave
              <select value={planRollingWindowDays} onChange={(e) => setPlanRollingWindowDays(Number(e.target.value))}>
                <option value={3}>3 days per wave (recommended)</option>
                <option value={2}>2 days per wave</option>
                <option value={5}>5 days per wave</option>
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

          <label style={{ marginBottom: 12 }}>
            Campaign topic focus
            <input
              value={planBrief}
              onChange={(e) => setPlanBrief(e.target.value)}
              placeholder="e.g. Daily tech news and creator productivity tips"
            />
          </label>

          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 14 }}>
            <label className="checkbox-row">
              <input type="checkbox" checked={planAutoResearch} onChange={(e) => setPlanAutoResearch(e.target.checked)} />
              <span>Find trending topics automatically</span>
            </label>
            <label className="checkbox-row">
              <input type="checkbox" checked={planAutoRender} onChange={(e) => setPlanAutoRender(e.target.checked)} />
              <span>Auto-render MP4 videos</span>
            </label>
          </div>

          <button type="submit" className="button primary wide" disabled={!channelId || busy}>
            <Sparkles size={15} /> Launch {planDays}-Day Campaign (Start First {Math.min(planDays, planRollingWindowDays)} Days Now)
          </button>
        </form>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Optional: Upload Your Own Background Clips ({assets.length})</h2>
              <p>Leave empty to automatically create voiceover + synced scene visuals for every script.</p>
            </div>
          </div>
          <div className="form-grid" style={{ marginTop: 12 }}>
            <label>
              Clip ownership
              <select value={rights} onChange={(e) => setRights(e.target.value)}>
                <option value="user_owned">My own footage</option>
                <option value="licensed">Licensed stock clip</option>
                <option value="original_ai">Original AI video</option>
              </select>
            </label>
            <label>
              Upload MP4 / MOV / WebM clip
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
                  await act(() => api('/assets/import', { method: 'POST', body: form }), 'Background clip uploaded');
                  e.target.value = '';
                }}
              />
            </label>
          </div>
          {assets.length > 0 && (
            <div className="checklist">
              {assets.map((a) => (
                <div key={a.id} className="checklist-item">
                  <span>
                    {a.metadata?.filename} ({a.duration_seconds ? `${a.duration_seconds}s` : 'clip'})
                  </span>
                  <button
                    type="button"
                    className="delete-link"
                    onClick={() => act(() => api(`/assets/${a.id}`, { method: 'DELETE' }), 'Clip removed')}
                  >
                    <Trash2 size={13} /> Remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function ReviewAndUploadSection({
  channels,
  drafts,
  jobs,
  published,
  dashboard,
  settings,
  firebaseUser,
  focusedDraftId,
  onClearFocusedDraft,
  onOpenChannels,
  onDownloadSrt,
  act,
  busy,
  setError,
  showToast,
}) {
  const [selectedDraftId, setSelectedDraftId] = useState('');
  const [privacyStatus, setPrivacyStatus] = useState('private');
  const [publishAt, setPublishAt] = useState('');
  const [confirmLive, setConfirmLive] = useState(false);
  const [publishError, setPublishError] = useState('');
  const [publishNotice, setPublishNotice] = useState('');
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadCaption, setUploadCaption] = useState('');
  const [uploadSubtitles, setUploadSubtitles] = useState(true);
  const [subtitleLanguage, setSubtitleLanguage] = useState('English');
  const [showSrtEditor, setShowSrtEditor] = useState(false);
  const [srtDraftText, setSrtDraftText] = useState('');
  const [previewUrls, setPreviewUrls] = useState({});
  const [thumbUrls, setThumbUrls] = useState({});
  const [qualityReports, setQualityReports] = useState({});
  const previewBlobUrlsRef = useRef(new Set());
  const [regeneratingId, setRegeneratingId] = useState(null);
  const uploadBoxRef = useRef(null);

  // Timezone-aware live schedule timer state
  const [schedulerStatus, setSchedulerStatus] = useState(null);
  const [timerTimezone, setTimerTimezone] = useState(settings?.timezone || 'Asia/Kolkata');
  const [timerChannelId, setTimerChannelId] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const lastAutoTriggerKeyRef = useRef('');

  // Dynamic character action/emotion/voice editing + live scene frame previews
  const [sceneEditsByDraft, setSceneEditsByDraft] = useState({});
  const [dirtySceneDraftIds, setDirtySceneDraftIds] = useState({});
  const [sceneThumbUrls, setSceneThumbUrls] = useState({});
  const [loadingSceneThumb, setLoadingSceneThumb] = useState('');

  useEffect(() => {
    const tracked = previewBlobUrlsRef.current;
    return () => {
      for (const u of tracked) {
        URL.revokeObjectURL(u);
      }
      tracked.clear();
    };
  }, []);

  useEffect(() => {
    if (settings?.timezone) {
      setTimerTimezone(settings.timezone);
    }
  }, [settings?.timezone]);

  async function refreshSchedulerTimer(tz = timerTimezone, chId = timerChannelId) {
    try {
      const qs = new URLSearchParams();
      if (tz) qs.set('timezone', tz);
      if (chId) qs.set('channel_id', String(chId));
      const res = await api(`/scheduler/status?${qs.toString()}`);
      setSchedulerStatus(res);
    } catch {
      // ignore transient poll failures
    }
  }

  useEffect(() => {
    void refreshSchedulerTimer(timerTimezone, timerChannelId);
    const pollId = setInterval(() => {
      void refreshSchedulerTimer(timerTimezone, timerChannelId);
    }, 15000);
    const clockId = setInterval(() => {
      setNowTick(Date.now());
    }, 1000);
    return () => {
      clearInterval(pollId);
      clearInterval(clockId);
    };
  }, [timerTimezone, timerChannelId, dashboard?.scheduler_paused, channels.length]);

  const timerSnapshot = schedulerStatus?.timer || null;
  const activeTimerTz = timerSnapshot?.timezone || timerTimezone || settings?.timezone || 'Asia/Kolkata';
  const remainingTimerSeconds = useMemo(() => {
    if (!timerSnapshot?.next_trigger_at) return null;
    return Math.max(0, Math.floor((Date.parse(timerSnapshot.next_trigger_at) - nowTick) / 1000));
  }, [timerSnapshot?.next_trigger_at, nowTick]);

  useEffect(() => {
    if (
      remainingTimerSeconds === 0 &&
      timerSnapshot?.next_trigger_at &&
      schedulerStatus &&
      !schedulerStatus.paused &&
      lastAutoTriggerKeyRef.current !== timerSnapshot.next_trigger_at
    ) {
      lastAutoTriggerKeyRef.current = timerSnapshot.next_trigger_at;
      void api('/scheduler/resume', { method: 'POST' })
        .then(() => {
          showToast?.(`Schedule timer triggered (${activeTimerTz})`);
          return refreshSchedulerTimer(timerTimezone, timerChannelId);
        })
        .catch(() => {});
    }
  }, [remainingTimerSeconds, timerSnapshot?.next_trigger_at, schedulerStatus?.paused, activeTimerTz]);

  const selectedDraft = drafts.find((d) => String(d.id) === selectedDraftId) || null;
  const selectedChannel = selectedDraft ? channels.find((c) => c.id === selectedDraft.channel_id) : null;

  useEffect(() => {
    if (focusedDraftId) {
      setSelectedDraftId(String(focusedDraftId));
      onClearFocusedDraft?.();
      setTimeout(() => {
        try {
          uploadBoxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch {
          // ignore
        }
      }, 60);
    } else if (!selectedDraftId && drafts.length) {
      const firstReady = drafts.find((d) => d.rendered_url || d.staged_video_url);
      if (firstReady) setSelectedDraftId(String(firstReady.id));
    }
  }, [focusedDraftId, drafts.length]);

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
    setPrivacyStatus(selectedChannel?.default_privacy_status || 'private');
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
    if (resp.ok) setSrtDraftText(await resp.text());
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
      'Caption & subtitles saved',
    );
  }

  async function loadVideoPreview(draft) {
    try {
      setError('');
      const prevUrl = previewUrls[draft.id];
      if (prevUrl && prevUrl.startsWith('blob:')) {
        URL.revokeObjectURL(prevUrl);
        previewBlobUrlsRef.current.delete(prevUrl);
      }
      if (draft.rendered_url) {
        if (draft.channel_id && draft.id) {
          try {
            const streamUrl = await fetchSignedMediaUrl(draft.channel_id, draft.id);
            setPreviewUrls((prev) => ({ ...prev, [draft.id]: streamUrl }));
            return;
          } catch {
            // fall back to authenticated blob fetch below
          }
        }
        try {
          const blobUrl = await fetchAuthenticatedBlobUrl(draft.rendered_url);
          previewBlobUrlsRef.current.add(blobUrl);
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

  async function loadThumbPreview(draft) {
    if (!draft?.thumbnail_url) return;
    try {
      const blobUrl = await fetchAuthenticatedBlobUrl(draft.thumbnail_url);
      previewBlobUrlsRef.current.add(blobUrl);
      setThumbUrls((prev) => ({ ...prev, [draft.id]: blobUrl }));
    } catch (err) {
      setError(err.message);
    }
  }

  async function loadScenePreview(draftId, sceneIdx, emotion, action) {
    const key = `${draftId}:${sceneIdx}`;
    setLoadingSceneThumb(key);
    try {
      const qs = new URLSearchParams();
      if (emotion) qs.set('emotion', emotion);
      if (action) qs.set('action', action);
      const blobUrl = await fetchAuthenticatedBlobUrl(`/api/content/${draftId}/scenes/${sceneIdx}/preview?${qs.toString()}`);
      setSceneThumbUrls((prev) => {
        const old = prev[key];
        if (old && old.startsWith('blob:')) {
          URL.revokeObjectURL(old);
          previewBlobUrlsRef.current.delete(old);
        }
        previewBlobUrlsRef.current.add(blobUrl);
        return { ...prev, [key]: blobUrl };
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setLoadingSceneThumb('');
    }
  }

  function updateDraftSceneField(draft, sceneIdx, field, value) {
    const baseScenes = Array.isArray(sceneEditsByDraft[draft.id])
      ? sceneEditsByDraft[draft.id]
      : Array.isArray(draft.suggested_scenes)
        ? draft.suggested_scenes
        : [];
    const nextScenes = baseScenes.map((sc, i) => (i === sceneIdx ? { ...sc, [field]: value } : sc));
    setSceneEditsByDraft((prev) => ({ ...prev, [draft.id]: nextScenes }));
    setDirtySceneDraftIds((prev) => ({ ...prev, [draft.id]: true }));
    const key = `${draft.id}:${sceneIdx}`;
    if (sceneThumbUrls[key] && (field === 'emotion' || field === 'action')) {
      const target = nextScenes[sceneIdx] || {};
      void loadScenePreview(draft.id, sceneIdx, target.emotion, target.action);
    }
  }

  async function saveDraftScenes(draft) {
    const updatedScenes = sceneEditsByDraft[draft.id];
    if (!updatedScenes) return;
    await act(
      () =>
        api(`/content/${draft.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ suggested_scenes: updatedScenes }),
        }),
      'Saved character emotions, actions & voice styles — click Render Video to apply',
    );
    setDirtySceneDraftIds((prev) => {
      const next = { ...prev };
      delete next[draft.id];
      return next;
    });
  }

  async function runQualityCheckForDraft(draftId) {
    try {
      const res = await api(`/content/${draftId}/quality-check`, { method: 'POST' });
      setQualityReports((prev) => ({ ...prev, [draftId]: res }));
      showToast?.(res.passed ? 'Quality Check passed!' : 'Quality Check found blocking issues');
    } catch (err) {
      setError(err.message);
    }
  }

  async function regenerateDraft(draft, options = {}) {
    if (!draft?.id) return;
    setRegeneratingId(draft.id);
    try {
      const res = await act(() =>
        api(`/content/${draft.id}/regenerate`, {
          method: 'POST',
          body: JSON.stringify({
            prefer_alternate_model: options.prefer_alternate_model !== false,
          }),
        }),
      );
      if (res) {
        const oldUrl = previewUrls[draft.id];
        if (oldUrl && oldUrl.startsWith('blob:')) {
          URL.revokeObjectURL(oldUrl);
          previewBlobUrlsRef.current.delete(oldUrl);
        }
        setPreviewUrls((prev) => {
          const next = { ...prev };
          delete next[draft.id];
          return next;
        });
        showToast?.(`Script & scenes refreshed using ${res.provider}:${res.model}. Click Render Video to rebuild MP4.`);
      }
    } finally {
      setRegeneratingId(null);
    }
  }

  async function publishInstagramWithDefaultBucket(draft) {
    if (!draft.rendered_url && !draft.staged_video_url) {
      throw new Error('Render the video first before uploading to Instagram.');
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
      if (!resp.ok) throw new Error('Could not read rendered video before upload.');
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

    if (!selectedDraft.rendered_url && !selectedDraft.staged_video_url) {
      setPublishError('Render this video first before uploading.');
      return;
    }
    if (!selectedChannel.connected) {
      setPublishError(`Connect your ${selectedChannel.platform} account in Channels & Insights first.`);
      return;
    }
    if (selectedDraft.approval_status !== 'approved') {
      setPublishError('Approve this draft first using the checklist below.');
      return;
    }
    if (!settings.simulation_mode && !confirmLive) {
      setPublishError('Please check the confirmation box before uploading live.');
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
    }, settings.simulation_mode ? 'Test upload completed' : 'Video uploaded!');

    if (res) {
      setPublishNotice(res.message || (res.platform_url ? `Live at: ${res.platform_url}` : 'Upload finished.'));
    }
  }

  const ytHasUploadScope = Boolean(selectedChannel?.granted_scopes?.includes('youtube.upload'));
  const igHasPublishScope = Boolean(
    selectedChannel?.granted_scopes?.includes('instagram_business_content_publish') ||
      selectedChannel?.granted_scopes?.includes('instagram_business_content_publishing') ||
      selectedChannel?.granted_scopes?.includes('instagram_content_publish') ||
      selectedChannel?.granted_scopes?.includes('webhook_publish'),
  );
  const draftHasMp4 = Boolean(selectedDraft?.rendered_url || selectedDraft?.staged_video_url);

  return (
    <div style={{ display: 'grid', gap: 18 }}>
      <div className="two-col" ref={uploadBoxRef}>
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Upload Video &amp; Captions</h2>
              <p>Review title, hashtags, and .srt captions before posting to YouTube or Instagram.</p>
            </div>
          </div>

          <div className="auth-form" style={{ marginTop: 14 }}>
            <label>
              Choose video
              <select value={selectedDraftId} onChange={(e) => setSelectedDraftId(e.target.value)}>
                <option value="">Select a video…</option>
                {drafts.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.title} — {d.rendered_url || d.staged_video_url ? 'Video ready' : 'Needs render'} (
                    {d.approval_status === 'approved' ? 'Approved' : 'Needs review'})
                  </option>
                ))}
              </select>
            </label>

            {selectedDraft && (
              <>
                {selectedChannel?.platform === 'youtube' && (
                  <label>
                    YouTube / Shorts Title
                    <input value={uploadTitle} maxLength={100} onChange={(e) => setUploadTitle(e.target.value)} />
                  </label>
                )}

                <label>
                  Caption, Description &amp; Hashtags
                  <textarea
                    rows={4}
                    value={uploadCaption}
                    onChange={(e) => setUploadCaption(e.target.value)}
                    placeholder="Edit description and hashtags…"
                  />
                </label>

                <div className="checklist">
                  <div className="checklist-item">
                    <span>Subtitles (.srt file)</span>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {selectedDraft.subtitle_url && (
                        <>
                          <button
                            type="button"
                            className="button secondary sm"
                            onClick={() => (showSrtEditor ? setShowSrtEditor(false) : loadSrtForEditor())}
                          >
                            {showSrtEditor ? 'Hide Editor' : 'Edit .srt'}
                          </button>
                          <button
                            type="button"
                            className="button secondary sm"
                            onClick={() => onDownloadSrt(selectedDraft.subtitle_url, selectedDraft.id)}
                          >
                            <Download size={13} /> Download .srt
                          </button>
                        </>
                      )}
                      <button type="button" className="button secondary sm" disabled={busy} onClick={saveUploadMetadata}>
                        Save Changes
                      </button>
                    </div>
                  </div>

                  {showSrtEditor && (
                    <textarea
                      rows={6}
                      className="mono"
                      value={srtDraftText}
                      onChange={(e) => setSrtDraftText(e.target.value)}
                    />
                  )}

                  <label className="checkbox-row">
                    <input type="checkbox" checked={uploadSubtitles} onChange={(e) => setUploadSubtitles(e.target.checked)} />
                    <span>
                      {selectedChannel?.platform === 'youtube'
                        ? 'Upload closed caption (.srt) track to YouTube'
                        : 'Include transcript in Instagram Reel caption'}
                    </span>
                  </label>
                </div>

                {selectedChannel?.platform === 'youtube' && (
                  <div className="form-grid" style={{ margin: 0 }}>
                    <label>
                      YouTube Privacy
                      <select value={privacyStatus} onChange={(e) => setPrivacyStatus(e.target.value)}>
                        <option value="private">Private</option>
                        <option value="unlisted">Unlisted</option>
                        <option value="public">Public</option>
                      </select>
                    </label>
                    <label>
                      Schedule date/time (optional)
                      <input type="datetime-local" value={publishAt} onChange={(e) => setPublishAt(e.target.value)} />
                    </label>
                  </div>
                )}

                {selectedChannel && (
                  <div className="checklist">
                    <div className="checklist-item">
                      <span>1. Video File</span>
                      {draftHasMp4 ? (
                        <span className="status-text ok">Ready</span>
                      ) : (
                        <button
                          type="button"
                          className="button secondary sm"
                          disabled={busy}
                          onClick={() =>
                            act(
                              () => api(`/content/${selectedDraft.id}/render`, { method: 'POST', body: JSON.stringify({ async: true }) }),
                              'Rendering video…',
                            )
                          }
                        >
                          Render Video
                        </button>
                      )}
                    </div>
                    <div className="checklist-item">
                      <span>2. Script Approval</span>
                      {selectedDraft.approval_status === 'approved' ? (
                        <span className="status-text ok">Approved</span>
                      ) : (
                        <button
                          type="button"
                          className="button primary sm"
                          disabled={busy}
                          onClick={() =>
                            act(
                              () =>
                                api(`/content/${selectedDraft.id}/approve`, {
                                  method: 'POST',
                                  body: JSON.stringify({ approval_status: 'approved' }),
                                }),
                              'Approved for upload',
                            )
                          }
                        >
                          Approve Now
                        </button>
                      )}
                    </div>
                    <div className="checklist-item">
                      <span>3. Channel Sign-In</span>
                      {selectedChannel.connected &&
                      ((selectedChannel.platform === 'youtube' && ytHasUploadScope) ||
                        (selectedChannel.platform === 'instagram' && igHasPublishScope)) ? (
                        <span className="status-text ok">Connected</span>
                      ) : (
                        <button type="button" className="button secondary sm" onClick={onOpenChannels}>
                          Connect in Channels
                        </button>
                      )}
                    </div>
                    <div className="checklist-item">
                      <span>4. Upload Mode</span>
                      <button
                        type="button"
                        className="button secondary sm"
                        disabled={busy}
                        onClick={() =>
                          act(
                            () =>
                              api('/settings', {
                                method: 'PATCH',
                                body: JSON.stringify({ simulation_mode: !settings.simulation_mode }),
                              }),
                            settings.simulation_mode ? 'Live upload mode turned ON' : 'Test mode turned ON',
                          )
                        }
                      >
                        {settings.simulation_mode ? 'Test Mode (Switch to Live)' : 'Live Upload Mode'}
                      </button>
                    </div>
                  </div>
                )}

                <label className="checkbox-row">
                  <input type="checkbox" checked={confirmLive} onChange={(e) => setConfirmLive(e.target.checked)} />
                  <span>I confirm this video &amp; captions are ready to publish.</span>
                </label>

                {publishError && (
                  <div className="error-banner" style={{ margin: 0 }}>
                    <AlertTriangle size={15} />
                    <span>{publishError}</span>
                  </div>
                )}
                {publishNotice && (
                  <div className="callout" style={{ margin: 0, background: 'var(--ok-bg)', borderColor: 'var(--ok-border)', color: 'var(--ok-text)' }}>
                    <CheckCircle2 size={15} />
                    <span>{publishNotice}</span>
                  </div>
                )}

                <button type="button" className="button primary wide" disabled={busy} onClick={handlePublishSubmit}>
                  <Send size={15} />
                  {settings.simulation_mode
                    ? `Test Upload (${selectedChannel?.platform || 'Channel'})`
                    : `Publish Live to ${
                        selectedChannel?.platform === 'youtube'
                          ? 'YouTube'
                          : selectedChannel?.account_type === 'WEBHOOK_BRIDGE'
                            ? 'Instagram (Webhook Bridge)'
                            : selectedChannel?.account_type === 'FACEBOOK_GRAPH_IG'
                              ? 'Instagram (Facebook Graph)'
                              : 'Instagram'
                      }`}
                </button>

                {selectedChannel?.platform === 'instagram' && draftHasMp4 && (
                  <div className="checklist-item" style={{ marginTop: 4 }}>
                    <span style={{ fontSize: 12 }}>
                      <b>Manual Share Fallback:</b> Download Reel MP4 &amp; copy caption
                    </span>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="button secondary sm"
                        onClick={async () => {
                          try {
                            const url = selectedDraft.rendered_url
                              ? await fetchAuthenticatedBlobUrl(`${selectedDraft.rendered_url}${selectedDraft.rendered_url.includes('?') ? '&' : '?'}download=1`)
                              : selectedDraft.staged_video_url;
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = `reel-${selectedDraft.id}.mp4`;
                            document.body.appendChild(a);
                            a.click();
                            a.remove();
                            showToast?.('Reel MP4 download started');
                          } catch (err) {
                            setPublishError(err?.message || 'Failed to download MP4');
                          }
                        }}
                      >
                        <Download size={13} /> Download MP4
                      </button>
                      <button
                        type="button"
                        className="button secondary sm"
                        onClick={() => {
                          navigator.clipboard?.writeText(uploadCaption || selectedDraft.caption_text || selectedDraft.description || '').then(
                            () => showToast?.('Reel caption & hashtags copied'),
                            () => setPublishError('Could not copy caption'),
                          );
                        }}
                      >
                        <Copy size={13} /> Copy Caption
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Queue &amp; Published History</h2>
              <p>
                Scheduler: {dashboard?.scheduler_paused ? 'Paused' : 'Running'} · {published.length} live video(s)
              </p>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="button secondary sm"
                onClick={() => act(() => api('/scheduler/pause', { method: 'POST' }), 'Queue paused')}
              >
                <Pause size={13} /> Pause
              </button>
              <button
                type="button"
                className="button primary sm"
                onClick={() => act(() => api('/scheduler/resume', { method: 'POST' }), 'Queue resumed')}
              >
                <Play size={13} /> Resume
              </button>
            </div>
          </div>

          <div className="schedule-timer-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Clock size={16} />
                <div>
                  <b style={{ fontSize: 13 }}>Timezone Schedule Timer</b>
                  <div className="meta-line">
                    {activeTimerTz} · Trigger target: {timerSnapshot?.schedule_timer_time || '09:00'} (window {timerSnapshot?.window_start || '09:00'}–{timerSnapshot?.window_end || '21:00'})
                  </div>
                </div>
              </div>
              <span className={`status-text ${timerSnapshot?.within_window ? 'ok' : 'warn'}`}>
                {timerSnapshot?.within_window ? 'Publish Window Active' : 'Waiting for Window'}
              </span>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <div>
                <div className="meta-line">Current Local Time ({activeTimerTz})</div>
                <div className="schedule-timer-clock">{formatLocalClockInTimezone(new Date(nowTick), activeTimerTz)}</div>
              </div>
              <div>
                <div className="meta-line">Next Auto-Trigger Countdown</div>
                <div className="schedule-timer-clock">
                  {remainingTimerSeconds !== null ? formatCountdownClock(remainingTimerSeconds) : '--:--:--'}
                </div>
              </div>
            </div>

            <div className="form-grid" style={{ margin: 0 }}>
              <label>
                Timezone
                <select value={timerTimezone} onChange={(e) => setTimerTimezone(e.target.value)}>
                  {buildTimezoneList(settings?.timezone, timerTimezone).map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </label>
              {channels.length > 0 && (
                <label>
                  Channel schedule target
                  <select
                    value={timerChannelId}
                    onChange={(e) => {
                      const nextChId = e.target.value;
                      setTimerChannelId(nextChId);
                      const chObj = channels.find((c) => String(c.id) === nextChId);
                      if (chObj?.timezone) setTimerTimezone(chObj.timezone);
                    }}
                  >
                    <option value="">Studio Default / First Channel</option>
                    {channels.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.schedule_timer_time || c.publish_window_start || '09:00'} · {c.timezone || 'Asia/Kolkata'})
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </div>

          <div className="checklist" style={{ marginTop: 14 }}>
            {jobs.slice(0, 8).map((j) => (
              <div className="checklist-item" key={j.id} style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <b>
                    {j.job_type.replaceAll('_', ' ')} — {j.progress}%
                  </b>
                  <span
                    className={`status-text ${
                      j.status === 'ready' || j.status === 'published'
                        ? 'ok'
                        : j.status === 'failed' || j.status === 'canceled'
                          ? 'err'
                          : 'info'
                    }`}
                  >
                    {j.status}
                  </span>
                </div>
                {j.error && <div className="meta-line" style={{ color: 'var(--err-text)' }}>{j.error}</div>}
                <div className="draft-actions">
                  {['failed', 'canceled'].includes(j.status) && (
                    <button
                      type="button"
                      className="button secondary sm"
                      onClick={() => act(() => api(`/jobs/${j.id}/retry`, { method: 'POST' }), 'Retrying job')}
                    >
                      Retry
                    </button>
                  )}
                  {['pending', 'running', 'scheduled'].includes(j.status) && (
                    <button
                      type="button"
                      className="delete-link"
                      onClick={() => act(() => api(`/jobs/${j.id}/cancel`, { method: 'POST' }), 'Job canceled')}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            ))}
            {jobs.length === 0 && <p className="muted">No active or recent upload jobs.</p>}
          </div>

          {published.length > 0 && (
            <div style={{ marginTop: 16 }}>
              <b style={{ display: 'block', marginBottom: 8 }}>Published Videos</b>
              <div className="checklist">
                {published.slice(0, 6).map((p) => (
                  <div className="checklist-item" key={p.id}>
                    <span>
                      <b>{p.platform.toUpperCase()}</b> · {new Date(p.published_at).toLocaleDateString()} ({p.privacy_status})
                    </span>
                    {p.platform_url && (
                      <a className="source-link" href={p.platform_url} target="_blank" rel="noreferrer">
                        Open Video <ArrowUpRight size={13} />
                      </a>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>All Scripts &amp; Rendered Videos ({drafts.length})</h2>
            <p>Review scripts, check facts, preview rendered MP4s, or trigger a fresh video render.</p>
          </div>
        </div>
        {drafts.length ? (
          <div className="draft-list">
            {drafts.map((d) => (
              <article className="draft-card" key={d.id}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, flexWrap: 'wrap' }}>
                  <div>
                    <b style={{ fontSize: 15 }}>{d.title}</b>
                    <div className="meta-line">
                      {d.content_format || 'short'} · {d.aspect_ratio || '9:16'} · {d.duration_seconds}s ·{' '}
                      {d.script ? `${d.script.trim().split(/\s+/).filter(Boolean).length} words` : '0 words'} · {d.status} · {d.language}
                    </div>
                  </div>
                  <span
                    className={`status-text ${
                      d.approval_status === 'approved' ? 'ok' : d.approval_status === 'rejected' ? 'err' : 'warn'
                    }`}
                  >
                    {d.approval_status === 'approved'
                      ? 'Approved'
                      : d.approval_status === 'rejected'
                        ? 'Skipped'
                        : 'Needs Review'}
                  </span>
                </div>

                <div className="draft-detail-box">
                  {d.hook && (
                    <div>
                      <h4>Opening Hook</h4>
                      <div>{d.hook}</div>
                    </div>
                  )}
                  <div>
                    <h4>Voiceover Script</h4>
                    <div style={{ whiteSpace: 'pre-wrap' }}>{d.script}</div>
                  </div>
                  {d.description && (
                    <div>
                      <h4>Caption / Video Description</h4>
                      <div style={{ whiteSpace: 'pre-wrap' }}>{d.description}</div>
                    </div>
                  )}
                  {d.hashtags?.length > 0 && (
                    <div>
                      <h4>Hashtags</h4>
                      <div className="hashtag-inline-list">
                        {d.hashtags.map((tag, idx) => (
                          <span key={idx}>{tag}</span>
                        ))}
                      </div>
                    </div>
                  )}
                  {(() => {
                    const activeScenes = Array.isArray(sceneEditsByDraft[d.id])
                      ? sceneEditsByDraft[d.id]
                      : Array.isArray(d.suggested_scenes)
                        ? d.suggested_scenes
                        : [];
                    if (!activeScenes.length) return null;
                    return (
                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <h4 style={{ margin: 0 }}>Synced Scenes &amp; Dynamic Character Actions ({activeScenes.length})</h4>
                          {dirtySceneDraftIds[d.id] && (
                            <button
                              type="button"
                              className="button primary sm"
                              disabled={busy}
                              onClick={() => saveDraftScenes(d)}
                            >
                              Save Scene Expressions &amp; Voices
                            </button>
                          )}
                        </div>
                        <div className="scene-editor-list">
                          {activeScenes.map((sc, idx) => {
                            const thumbKey = `${d.id}:${idx}`;
                            const curEmotion = sc.emotion || 'confident';
                            const curAction = sc.action || 'explaining';
                            return (
                              <div className="scene-editor-card" key={idx}>
                                <div>
                                  <div>
                                    <b>{sc.timestamp_range || `Scene ${idx + 1}`}:</b> {sc.narration_line || sc.visual_cue}{' '}
                                    <span className="status-text" style={{ fontSize: 11, padding: '1px 6px' }}>
                                      {sc.visual_mode === 'character' ? 'Character Explainer' : 'Photo + Character Backup'}
                                    </span>
                                  </div>
                                  {(sc.key_term || sc.term_explanation || sc.relevant_example) && (
                                    <div className="studio-reference-card compact" style={{ marginTop: 8 }}>
                                      <div className="studio-reference-header">
                                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                          <span className="studio-reference-dot" />
                                          KEY TERM &amp; EXAMPLE · SCENE {String(idx + 1).padStart(2, '0')}
                                        </span>
                                        <span className="studio-reference-pulse" />
                                      </div>
                                      <div className="studio-reference-body">
                                        {sc.key_term && <div className="studio-reference-term">{sc.key_term}</div>}
                                        {sc.term_explanation && (
                                          <div className="studio-reference-explain">{sc.term_explanation}</div>
                                        )}
                                        {sc.relevant_example && (
                                          <div className="studio-relevant-example-box">
                                            <div className="studio-relevant-example-label">RELEVANT EXAMPLE</div>
                                            <div className="studio-relevant-example-text">{sc.relevant_example}</div>
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  )}
                                  {sc.visual_cue && sc.narration_line && (
                                    <div className="meta-line">Visual: {sc.visual_cue}</div>
                                  )}
                                  {sc.image_search_query && sc.visual_mode !== 'character' && (
                                    <div className="scene-query-hint">Photo query: {sc.image_search_query}</div>
                                  )}
                                  <div className="scene-controls-row">
                                    <label>
                                      Emotion
                                      <select
                                        value={curEmotion}
                                        onChange={(e) => updateDraftSceneField(d, idx, 'emotion', e.target.value)}
                                      >
                                        {SCENE_EMOTION_OPTIONS.map((em) => (
                                          <option key={em.id} value={em.id}>
                                            {em.label}
                                          </option>
                                        ))}
                                      </select>
                                    </label>
                                    <label>
                                      Character Action
                                      <select
                                        value={curAction}
                                        onChange={(e) => updateDraftSceneField(d, idx, 'action', e.target.value)}
                                      >
                                        {CHARACTER_ACTION_OPTIONS.map((ac) => (
                                          <option key={ac.id} value={ac.id}>
                                            {ac.label}
                                          </option>
                                        ))}
                                      </select>
                                    </label>
                                    <label>
                                      Voice Style Cue
                                      <input
                                        value={sc.voice_style || ''}
                                        placeholder="e.g. warm confident"
                                        onChange={(e) => updateDraftSceneField(d, idx, 'voice_style', e.target.value)}
                                      />
                                    </label>
                                  </div>
                                </div>
                                <div style={{ display: 'grid', gap: 6, justifyItems: 'center' }}>
                                  {sceneThumbUrls[thumbKey] && (
                                    <img
                                      className={`scene-preview-thumb ${d.aspect_ratio === '16:9' || d.content_format === 'long_video' ? 'landscape' : ''}`}
                                      src={sceneThumbUrls[thumbKey]}
                                      alt={`Scene ${idx + 1} preview`}
                                    />
                                  )}
                                  <button
                                    type="button"
                                    className="button secondary sm"
                                    disabled={loadingSceneThumb === thumbKey}
                                    onClick={() => loadScenePreview(d.id, idx, curEmotion, curAction)}
                                  >
                                    {loadingSceneThumb === thumbKey ? 'Loading…' : sceneThumbUrls[thumbKey] ? 'Refresh Frame' : 'Preview Frame'}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}
                  {d.creative_suggestions?.length > 0 && (
                    <div>
                      <h4>Creative Tips</h4>
                      <ul>
                        {d.creative_suggestions.map((tip, idx) => (
                          <li key={idx}>{tip}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {d.claims_to_check?.length > 0 && (
                    <div>
                      <h4>Facts to Double-Check</h4>
                      <ul>
                        {d.claims_to_check.map((c, idx) => (
                          <li key={idx}>{c}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {d.cited_source_urls?.length > 0 && (
                    <div>
                      <h4>Sources Cited</h4>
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
                    type="button"
                    className="button primary sm"
                    disabled={busy || d.approval_status === 'approved'}
                    onClick={() =>
                      act(
                        () => api(`/content/${d.id}/approve`, { method: 'POST', body: JSON.stringify({ approval_status: 'approved' }) }),
                        'Approved',
                      )
                    }
                  >
                    <CheckCircle2 size={14} /> Approve
                  </button>
                  <button
                    type="button"
                    className="button secondary sm"
                    disabled={busy || d.status === 'canceled' || d.status === 'published' || d.status === 'rendering'}
                    onClick={() =>
                      act(
                        () =>
                          api(`/content/${d.id}/render`, {
                            method: 'POST',
                            body: JSON.stringify({
                              include_narration: true,
                              presenter_mode: d.presenter_mode || settings.presenter_mode || 'auto',
                              tts_effect: settings.tts_effect || 'studio',
                              async: true,
                            }),
                          }),
                        'Video render started',
                      )
                    }
                  >
                    <Video size={14} /> {d.status === 'rendering' ? 'Rendering…' : d.rendered_url ? 'Re-Render Video' : 'Render Video'}
                  </button>
                  {d.status !== 'canceled' && d.status !== 'published' && d.status !== 'rendering' && (
                    <button
                      type="button"
                      className="button subtle sm"
                      disabled={busy}
                      title="Render this video using the Animated Explainer Character on every scene"
                      onClick={() =>
                        act(
                          () =>
                            api(`/content/${d.id}/render`, {
                              method: 'POST',
                              body: JSON.stringify({
                                include_narration: true,
                                presenter_mode: 'character_only',
                                tts_effect: settings.tts_effect || 'studio',
                                async: true,
                              }),
                            }),
                          'Re-rendering with Animated Character presenter…',
                        )
                      }
                    >
                      <UserCheck size={13} /> Character Render
                    </button>
                  )}
                  {d.status !== 'canceled' && d.status !== 'published' && (
                    <button
                      type="button"
                      className="button secondary sm"
                      disabled={busy || regeneratingId === d.id}
                      title="Ask an alternate free AI model to rewrite a sharper, topic-locked script and scene queries"
                      onClick={() => regenerateDraft(d, { prefer_alternate_model: true })}
                    >
                      {regeneratingId === d.id ? (
                        <LoaderCircle size={13} className="spin" />
                      ) : (
                        <RefreshCw size={13} />
                      )}{' '}
                      Switch Model &amp; Regenerate
                    </button>
                  )}
                  {(d.rendered_url || d.staged_video_url) && (
                    <>
                      <button type="button" className="button secondary sm" onClick={() => loadVideoPreview(d)}>
                        Watch Video
                      </button>
                      <button
                        type="button"
                        className="button subtle sm"
                        onClick={() => setSelectedDraftId(String(d.id))}
                      >
                        <Send size={13} /> Select for Upload
                      </button>
                    </>
                  )}
                  {d.subtitle_url && (
                    <button type="button" className="button secondary sm" onClick={() => onDownloadSrt(d.subtitle_url, d.id)}>
                      <Download size={13} /> .srt
                    </button>
                  )}
                  <button
                    type="button"
                    className="button secondary sm"
                    disabled={busy}
                    onClick={() => runQualityCheckForDraft(d.id)}
                  >
                    <ShieldCheck size={13} /> Quality Check
                  </button>
                  {d.status !== 'canceled' && d.status !== 'published' && (
                    <button
                      type="button"
                      className="button secondary sm"
                      disabled={busy}
                      onClick={() =>
                        act(
                          () =>
                            api('/workers/enqueue', {
                              method: 'POST',
                              body: JSON.stringify({
                                channel_id: d.channel_id,
                                content_id: d.id,
                                job_type: 'render_local',
                              }),
                            }),
                          'Queued for Windows RTX 3060 Worker',
                        )
                      }
                    >
                      <Cpu size={13} /> Render on PC Worker
                    </button>
                  )}
                  {d.thumbnail_url && !thumbUrls[d.id] && (
                    <button type="button" className="button secondary sm" onClick={() => loadThumbPreview(d)}>
                      Thumbnail
                    </button>
                  )}
                  {d.status !== 'canceled' && d.status !== 'published' && (
                    <button
                      type="button"
                      className="delete-link"
                      disabled={busy}
                      onClick={() => act(() => api(`/content/${d.id}/cancel`, { method: 'POST' }), 'Video canceled')}
                    >
                      Cancel
                    </button>
                  )}
                </div>

                {(qualityReports[d.id] || (Array.isArray(d.quality_issues) && d.quality_issues.length > 0)) && (
                  <div className="quality-box" style={{ marginTop: 10 }}>
                    {(() => {
                      const live = qualityReports[d.id];
                      const issues = Array.isArray(live?.issues)
                        ? live.issues
                        : Array.isArray(d.quality_issues)
                          ? d.quality_issues
                          : [];
                      const errors = live?.errors || issues.filter((i) => i.severity === 'error').map((i) => i.message);
                      const warnings = live?.warnings || issues.filter((i) => i.severity === 'warning').map((i) => i.message);
                      const passed = live ? Boolean(live.passed) : errors.length === 0 && Boolean(d.quality_checked);
                      return (
                        <>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <b style={{ fontSize: 12.5 }}>
                              Quality Gate Status{typeof live?.score === 'number' ? ` · Score ${live.score}/100` : ''}
                            </b>
                            <span className={`status-text ${passed ? 'ok' : 'err'}`}>
                              {passed ? 'Passed' : `Blocked (${errors.length} issue)`}
                            </span>
                          </div>
                          {errors.length > 0 && (
                            <div className="meta-line" style={{ color: 'var(--err-text)' }}>
                              Errors: {errors.join(' · ')}
                            </div>
                          )}
                          {warnings.length > 0 && (
                            <div className="meta-line" style={{ color: 'var(--warn-text)' }}>
                              Notes: {warnings.join(' · ')}
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </div>
                )}

                {thumbUrls[d.id] && (
                  <div style={{ marginTop: 10 }}>
                    <img className="thumb-preview" src={thumbUrls[d.id]} alt={`${d.title} thumbnail`} />
                  </div>
                )}

                {previewUrls[d.id] && <StudioVideoPlayer item={d} src={previewUrls[d.id]} />}
              </article>
            ))}
          </div>
        ) : (
          <Empty
            icon={Clapperboard}
            title="No videos created yet"
            body="Switch to Create & Plan Campaign to make your first video."
          />
        )}
      </section>
    </div>
  );
}

/* ============================================================================
   5. ACCOUNT & SETTINGS (PREFERENCES + VOICE + AI PROVIDER + PROFILE)
   ============================================================================ */

function AccountSettingsPage({
  firebaseUser,
  verifiedMe,
  settings,
  trainingProfiles = [],
  onRefreshAuth,
  onRefreshSettings,
  onLogout,
  act,
  busy,
  setError,
  showToast,
  syncStateRef,
  onResetCreations,
}) {
  const [settingsTab, setSettingsTab] = useState('settings'); // 'settings' | 'team'
  const [confirmAuto, setConfirmAuto] = useState(false);
  const [llmProvider, setLlmProvider] = useState(settings.llm_provider || 'gemini');
  const [ollamaUrl, setOllamaUrl] = useState(settings.ollama_url || '');
  const [ollamaModel, setOllamaModel] = useState(settings.ollama_model || '');
  const [ollamaModels, setOllamaModels] = useState([]);
  const [ollamaStatusMsg, setOllamaStatusMsg] = useState('');
  const [ollamaStatusErr, setOllamaStatusErr] = useState('');
  const [testingOllama, setTestingOllama] = useState(false);

  const [routingMode, setRoutingMode] = useState(normalizeRoutingMode(settings.routing_mode));
  const [reportEmail, setReportEmail] = useState(settings.report_email || firebaseUser?.email || '');
  const [dailyReportEnabled, setDailyReportEnabled] = useState(settings.daily_report_enabled !== false);
  const [reportPreview, setReportPreview] = useState(null);
  const [reportHistory, setReportHistory] = useState([]);
  const [reportBusy, setReportBusy] = useState(false);

  const [resetChannelsToo, setResetChannelsToo] = useState(false);
  const [confirmResetStep, setConfirmResetStep] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [delError, setDelError] = useState('');
  const emailVerified = Boolean(verifiedMe?.email_verified ?? firebaseUser?.emailVerified);

  const isHostedCloudBrowser =
    typeof window !== 'undefined' &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1';
  const looksLikeLocalhostUrl = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(ollamaUrl.trim());

  useEffect(() => {
    setLlmProvider(settings.llm_provider || 'gemini');
    setOllamaUrl(settings.ollama_url || '');
    setOllamaModel(settings.ollama_model || '');
    if (settings.routing_mode) setRoutingMode(normalizeRoutingMode(settings.routing_mode));
    if (settings.report_email) setReportEmail(settings.report_email);
    setDailyReportEnabled(settings.daily_report_enabled !== false);
  }, [settings.llm_provider, settings.ollama_url, settings.ollama_model, settings.routing_mode, settings.report_email, settings.daily_report_enabled]);

  useEffect(() => {
    api('/reports/daily')
      .then((res) => setReportHistory(Array.isArray(res?.reports) ? res.reports : []))
      .catch(() => {});
  }, []);

  async function runOllamaConnectionTest(targetUrl = ollamaUrl, targetModel = ollamaModel) {
    const cleanUrl = String(targetUrl || '').trim();
    if (!cleanUrl) {
      throw new Error('Paste your Ollama tunnel URL (e.g. https://...trycloudflare.com) first.');
    }
    const report = await api('/ai/ollama/test', {
      method: 'POST',
      body: JSON.stringify({
        ollama_url: cleanUrl,
        ollama_model: String(targetModel || '').trim(),
      }),
    });
    const list = report.models || [];
    setOllamaModels(list);
    if (report.normalized_url && report.normalized_url !== cleanUrl) {
      setOllamaUrl(report.normalized_url);
    }
    if (report.resolved_model) {
      setOllamaModel(report.resolved_model);
    }
    return report;
  }

  async function testOllamaOnly() {
    setOllamaStatusMsg('');
    setOllamaStatusErr('');
    setTestingOllama(true);
    try {
      const report = await runOllamaConnectionTest();
      const summary = report.models.length
        ? `Connected (${report.latency_ms}ms)! Found ${report.models.length} model(s): ${report.models.map((m) => m.id).join(', ')}`
        : `Connected (${report.latency_ms}ms), but no models are installed yet.`;
      setOllamaStatusMsg(report.warning ? `${summary} (${report.warning})` : summary);
    } catch (err) {
      setOllamaModels([]);
      setOllamaStatusErr(err.message);
    } finally {
      setTestingOllama(false);
    }
  }

  async function switchToGeminiFallback() {
    setOllamaStatusErr('');
    setOllamaStatusMsg('');
    setLlmProvider('gemini');
    await act(
      () =>
        api('/settings', {
          method: 'PATCH',
          body: JSON.stringify({ llm_provider: 'gemini' }),
        }),
      'Switched AI Brain to Google Gemini (Free Tier)',
    );
  }

  async function saveAndTestOllama(e) {
    e.preventDefault();
    setOllamaStatusMsg('');
    setOllamaStatusErr('');
    setTestingOllama(true);

    try {
      if (llmProvider === 'gemini' && !ollamaUrl.trim()) {
        await act(
          () =>
            api('/settings', {
              method: 'PATCH',
              body: JSON.stringify({
                llm_provider: 'gemini',
                ollama_url: '',
                ollama_model: ollamaModel.trim(),
              }),
            }),
          'AI Brain set to Google Gemini (Free Tier)',
        );
        return;
      }

      if (ollamaUrl.trim()) {
        try {
          const report = await runOllamaConnectionTest(ollamaUrl, ollamaModel);
          const finalUrl = report.normalized_url || ollamaUrl.trim();
          const finalModel = report.resolved_model || ollamaModel.trim();
          await act(
            () =>
              api('/settings', {
                method: 'PATCH',
                body: JSON.stringify({
                  llm_provider: llmProvider,
                  ollama_url: finalUrl,
                  ollama_model: finalModel,
                }),
              }),
            llmProvider === 'ollama' ? 'Ollama connected & saved!' : 'AI settings saved',
          );
          const summary = report.models.length
            ? `Connected (${report.latency_ms}ms)! Active model: ${finalModel || report.models[0]?.id}. Available: ${report.models.map((m) => m.id).join(', ')}`
            : `Connected (${report.latency_ms}ms), but no models are installed yet.`;
          setOllamaStatusMsg(report.warning ? `${summary} (${report.warning})` : summary);
        } catch (err) {
          setOllamaModels([]);
          setOllamaStatusErr(err.message);
          // Persist the entered URL/provider silently without showing a misleading success toast
          await api('/settings', {
            method: 'PATCH',
            body: JSON.stringify({
              llm_provider: llmProvider,
              ollama_url: ollamaUrl.trim(),
              ollama_model: ollamaModel.trim(),
            }),
          }).catch(() => {});
        }
      } else {
        setOllamaStatusErr('Enter your Ollama tunnel URL (https://...trycloudflare.com) before selecting Local Ollama.');
      }
    } finally {
      setTestingOllama(false);
    }
  }

  async function handleDeleteAccount() {
    setDelError('');
    try {
      if (firebaseUser?.authType === 'firebase' && auth.currentUser) {
        await purgeUserWorkspaceFromFirestore(firebaseUser?.uid);
        if (syncStateRef?.current) {
          syncStateRef.current.knownDocs.clear();
          syncStateRef.current.hashes.clear();
        }
      }
      await api('/account', {
        method: 'DELETE',
        body: JSON.stringify({ confirm: confirmText }),
      });
      if (firebaseUser?.authType === 'firebase' && auth.currentUser) {
        await deleteCurrentFirebaseAccount();
      }
      await onLogout();
    } catch (err) {
      setDelError(mapFirebaseAuthError(err));
    }
  }

  return (
    <div>
      <div className="subtabs">
        <button
          type="button"
          className={`subtab ${settingsTab === 'settings' ? 'active' : ''}`}
          onClick={() => setSettingsTab('settings')}
        >
          Safety, AI Models &amp; 10 AM Reports
        </button>
        <button
          type="button"
          className={`subtab ${settingsTab === 'team' ? 'active' : ''}`}
          onClick={() => setSettingsTab('team')}
        >
          Team RBAC &amp; Audit Logs
        </button>
      </div>

      {settingsTab === 'team' ? (
        <TeamRbacAndAuditPanel act={act} busy={busy} setError={setError} showToast={showToast} />
      ) : (
        <div className="two-col">
          <div style={{ display: 'grid', gap: 16 }}>
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2>Safety, Voiceover &amp; Automation</h2>
              <p>Control when videos can upload live and pick your AI speaker voice.</p>
            </div>
          </div>
          <div className="checklist" style={{ marginTop: 14 }}>
            <div className="checklist-item">
              <span>Free-Tier Models Only</span>
              <button
                type="button"
                className="button secondary sm"
                disabled={busy}
                onClick={() =>
                  act(
                    () => api('/settings', { method: 'PATCH', body: JSON.stringify({ free_tier_only: !settings.free_tier_only }) }),
                    `Free-Tier Only ${!settings.free_tier_only ? 'enabled' : 'disabled'}`,
                  )
                }
              >
                {settings.free_tier_only ? 'Free Models Only (ON)' : 'All Models Allowed'}
              </button>
            </div>
            <div className="checklist-item">
              <span>AI Voiceover</span>
              <select
                style={{ width: 'auto' }}
                value={settings.tts_provider || 'gemini'}
                disabled={busy}
                onChange={(e) =>
                  act(
                    () => api('/settings', { method: 'PATCH', body: JSON.stringify({ tts_provider: e.target.value }) }),
                    'Voiceover setting saved',
                  )
                }
              >
                <option value="gemini">Free Gemini Voiceover (Default)</option>
                <option value="none">No Voiceover</option>
              </select>
            </div>
            <div className="checklist-item">
              <span>Speaker Voice</span>
              <select
                style={{ width: 'auto' }}
                value={settings.tts_voice || 'Kore'}
                disabled={busy || settings.tts_provider === 'none'}
                onChange={(e) =>
                  act(
                    () => api('/settings', { method: 'PATCH', body: JSON.stringify({ tts_voice: e.target.value }) }),
                    `Speaker changed to ${e.target.value}`,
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
              <span>Voiceover Mastering Effect</span>
              <select
                style={{ width: 'auto' }}
                value={settings.tts_effect || 'studio'}
                disabled={busy || settings.tts_provider === 'none'}
                onChange={(e) =>
                  act(
                    () => api('/settings', { method: 'PATCH', body: JSON.stringify({ tts_effect: e.target.value }) }),
                    `Voiceover effect changed to ${e.target.value}`,
                  )
                }
              >
                {TTS_EFFECT_OPTIONS.map((fx) => (
                  <option key={fx.id} value={fx.id}>
                    {fx.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="checklist-item">
              <span>Default Video Visual Mode</span>
              <select
                style={{ width: 'auto' }}
                value={settings.presenter_mode || 'auto'}
                disabled={busy}
                onChange={(e) =>
                  act(
                    () => api('/settings', { method: 'PATCH', body: JSON.stringify({ presenter_mode: e.target.value }) }),
                    'Default presenter mode updated',
                  )
                }
              >
                {PRESENTER_MODE_OPTIONS.map((pm) => (
                  <option key={pm.id} value={pm.id}>
                    {pm.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="checklist-item">
              <span>Active Trained AI Profile</span>
              <select
                style={{ width: 'auto' }}
                value={settings.active_training_profile_id || ''}
                disabled={busy}
                onChange={(e) =>
                  act(
                    () =>
                      api('/settings', {
                        method: 'PATCH',
                        body: JSON.stringify({
                          active_training_profile_id: e.target.value ? Number(e.target.value) : null,
                        }),
                      }),
                    e.target.value ? 'Default AI training profile updated' : 'Cleared global AI training profile',
                  )
                }
              >
                <option value="">None (Standard Studio AI)</option>
                {trainingProfiles.map((tp) => (
                  <option key={tp.id} value={tp.id}>
                    {tp.name} ({tp.character_design?.characterName || 'Alex'})
                  </option>
                ))}
              </select>
            </div>
            <div className="checklist-item">
              <span>Studio Default Timezone</span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <select
                  style={{ width: 'auto' }}
                  value={settings.timezone || 'Asia/Kolkata'}
                  disabled={busy}
                  onChange={(e) =>
                    act(
                      () => api('/settings', { method: 'PATCH', body: JSON.stringify({ timezone: e.target.value }) }),
                      `Timezone updated to ${e.target.value}`,
                    )
                  }
                >
                  {buildTimezoneList(settings.timezone).map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="button secondary sm"
                  disabled={busy}
                  onClick={() => {
                    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
                    void act(
                      () => api('/settings', { method: 'PATCH', body: JSON.stringify({ timezone: browserTz }) }),
                      `Timezone set to ${browserTz}`,
                    );
                  }}
                >
                  Use Browser Timezone
                </button>
              </div>
            </div>
            <div className="checklist-item">
              <span>Test Mode (Blocks live platform uploads)</span>
              <button
                type="button"
                className="button secondary sm"
                disabled={busy}
                onClick={() =>
                  act(
                    () => api('/settings', { method: 'PATCH', body: JSON.stringify({ simulation_mode: !settings.simulation_mode }) }),
                    settings.simulation_mode ? 'Live uploads unlocked' : 'Test mode enabled',
                  )
                }
              >
                {settings.simulation_mode ? 'Test Mode ON (Turn Off)' : 'Test Mode OFF (Turn On)'}
              </button>
            </div>
            <div className="checklist-item">
              <span>Cloud Run Automatic + AI Mode</span>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="button primary sm"
                  disabled={busy}
                  onClick={() =>
                    act(
                      () =>
                        api('/automation/cloud-ai-mode', {
                          method: 'POST',
                          body: JSON.stringify({}),
                        }),
                      'Cloud Run Automatic + AI Mode activated across your active channels',
                    )
                  }
                >
                  <Sparkles size={13} /> Enable Cloud AI Auto Mode
                </button>
                {!settings.automation_enabled && (
                  <label className="checkbox-row">
                    <input type="checkbox" checked={confirmAuto} onChange={(e) => setConfirmAuto(e.target.checked)} />
                    <span>Confirm</span>
                  </label>
                )}
                <button
                  type="button"
                  className="button secondary sm"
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
                      `Background automation ${!settings.automation_enabled ? 'enabled' : 'paused'}`,
                    )
                  }
                >
                  {settings.automation_enabled ? 'Queue ON (Pause)' : 'Paused (Enable)'}
                </button>
              </div>
            </div>
          </div>

          <VoiceoverCheckerWidget
            defaultVoice={settings.tts_voice || 'Kore'}
            defaultEffect={settings.tts_effect || 'studio'}
          />
        </section>

        <form className="panel" onSubmit={saveAndTestOllama}>
          <div className="panel-header">
            <div>
              <h2>AI Brain &amp; Local Ollama Setup</h2>
              <p>Use free-tier Gemini automatically (with built-in backup failover between free models) or connect your PC’s Ollama via a live Cloudflare / ngrok tunnel.</p>
            </div>
          </div>
          <div className="helper-hint" style={{ marginTop: 12, marginBottom: 4 }}>
            Automatic Model Failover is active: if your chosen free model stalls or hits a quota limit, ContentOS automatically tries backup free models (Gemini 4 Hydrogen ↔ Gemini 3.1 Flash Lite) or your alternate configured provider.
          </div>
          <div className="form-grid">
            <label>
              Preferred AI
              <select value={llmProvider} onChange={(e) => setLlmProvider(e.target.value)}>
                <option value="gemini">Google Gemini (Free Tier)</option>
                <option value="ollama">Local Ollama / Tunnel</option>
              </select>
            </label>
            <label>
              Ollama Model Name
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
                  placeholder="e.g. llama3.2"
                />
              )}
            </label>
          </div>
          <label style={{ marginBottom: 10 }}>
            Ollama Tunnel URL
            <input
              value={ollamaUrl}
              onChange={(e) => setOllamaUrl(e.target.value)}
              placeholder="https://your-tunnel.trycloudflare.com"
            />
          </label>

          {isHostedCloudBrowser && looksLikeLocalhostUrl && (
            <div className="callout" style={{ marginBottom: 10 }}>
              <AlertTriangle size={14} />
              <span>
                <code>localhost / 127.0.0.1</code> cannot be reached from the cloud studio server. Run{' '}
                <code>cloudflared</code> on your PC (commands below) and paste the <code>https://...trycloudflare.com</code> URL.
              </span>
            </div>
          )}

          {ollamaStatusMsg && (
            <div className="callout" style={{ marginBottom: 10, borderColor: '#bbf7d0', background: '#f0fdf4', color: '#166534' }}>
              <CheckCircle2 size={14} />
              <span>{ollamaStatusMsg}</span>
            </div>
          )}
          {ollamaStatusErr && (
            <div className="error-banner" style={{ marginBottom: 10, flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{ollamaStatusErr}</span>
              </div>
              {llmProvider === 'ollama' && (
                <button
                  type="button"
                  className="button secondary sm"
                  disabled={busy || testingOllama}
                  onClick={switchToGeminiFallback}
                >
                  Switch to Free Google Gemini Instead
                </button>
              )}
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
            <button
              type="button"
              className="button secondary"
              disabled={busy || testingOllama || !ollamaUrl.trim()}
              onClick={testOllamaOnly}
            >
              {testingOllama ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />} Test URL
            </button>
            <button type="submit" className="button primary" disabled={busy || testingOllama}>
              {testingOllama ? <LoaderCircle size={14} className="spin" /> : <CheckCircle2 size={14} />} Save &amp; Connect
            </button>
          </div>

          <div className="draft-detail-box" style={{ marginTop: 4 }}>
            <b style={{ fontSize: 13 }}>Quick Tunnel Checklist (Run on your PC while using Ollama)</b>
            <div className="meta-line">
              1. Start Ollama locally (leave open):
            </div>
            <div className="code-cmd-row">
              <code>ollama serve</code>
              <button
                type="button"
                className="button secondary sm"
                onClick={() => {
                  navigator.clipboard?.writeText('ollama serve');
                  setOllamaStatusMsg('Copied: ollama serve');
                }}
              >
                <Copy size={12} /> Copy
              </button>
            </div>
            <div className="meta-line">
              2. Expose port 11434 with Cloudflare Tunnel (note the required <code>--http-host-header</code> flag):
            </div>
            <div className="code-cmd-row">
              <code>
                cloudflared tunnel --url http://localhost:11434 --http-host-header=&quot;localhost:11434&quot;
              </code>
              <button
                type="button"
                className="button secondary sm"
                onClick={() => {
                  navigator.clipboard?.writeText(
                    'cloudflared tunnel --url http://localhost:11434 --http-host-header="localhost:11434"',
                  );
                  setOllamaStatusMsg('Copied cloudflared command!');
                }}
              >
                <Copy size={12} /> Copy
              </button>
            </div>
            <div className="meta-line">
              Quick <code>trycloudflare.com</code> URLs expire whenever <code>cloudflared</code> stops (Error 1033 / HTTP 530). Keep that terminal running and paste the latest <code>https://...trycloudflare.com</code> URL above.
            </div>
          </div>
        </form>
      </div>

      <div style={{ display: 'grid', gap: 16 }}>
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Your Studio Account</h2>
              <p>Email, backup sync status, and platform credentials readiness.</p>
            </div>
          </div>
          <div className="checklist" style={{ marginTop: 14 }}>
            <div className="checklist-item">
              <span>Account Email</span>
              <b>{verifiedMe?.email || firebaseUser.email}</b>
            </div>
            <div className="checklist-item">
              <span>Email Verification</span>
              <span className={`status-text ${emailVerified ? 'ok' : 'warn'}`}>
                {emailVerified ? 'Verified' : 'Not verified'}
              </span>
            </div>
            <div className="checklist-item">
              <span>Gemini AI Key</span>
              <span className={`status-text ${settings.gemini_configured ? 'ok' : 'warn'}`}>
                {settings.gemini_configured ? 'Connected' : 'Not configured on server'}
              </span>
            </div>
            <div className="checklist-item">
              <span>YouTube OAuth</span>
              <span className={`status-text ${settings.google_oauth_configured ? 'ok' : 'warn'}`}>
                {settings.google_oauth_configured ? 'Ready' : 'Not configured'}
              </span>
            </div>
            <div className="checklist-item">
              <span>Instagram OAuth</span>
              <span className={`status-text ${(settings.meta_oauth_status?.fb_oauth_ready || settings.meta_oauth_configured) ? 'ok' : 'warn'}`}>
                {(settings.meta_oauth_status?.fb_oauth_ready || settings.meta_oauth_configured) ? 'Ready' : 'Not configured'}
              </span>
            </div>
            <div className="checklist-item">
              <span>Video Renderer (FFmpeg)</span>
              {settings.toolchain === undefined ? (
                <span className="status-text warn">Checking...</span>
              ) : (
                <span
                  className={`status-text ${settings.toolchain?.ffmpegAvailable ? 'ok' : 'err'}`}
                  title={settings.toolchain?.ffmpegAvailable ? (settings.toolchain?.ffmpegVersion || 'FFmpeg ready') : (settings.toolchain?.error || 'FFmpeg binary not found on this server')}
                >
                  {settings.toolchain?.ffmpegAvailable ? 'Ready' : 'Missing'}
                </span>
              )}
            </div>
            {settings.toolchain && !settings.toolchain.ffmpegAvailable && settings.toolchain.error && (
              <div className="checklist-item" style={{ fontSize: '0.82rem', opacity: 0.85 }}>
                <span style={{ wordBreak: 'break-word' }}>{settings.toolchain.error}</span>
              </div>
            )}
          </div>
          <div className="draft-actions" style={{ marginTop: 14 }}>
            {firebaseUser?.authType === 'firebase' && !emailVerified && (
              <button
                type="button"
                className="button secondary"
                onClick={() => act(() => resendVerificationEmail(), 'Verification email sent')}
              >
                Resend Verification Email
              </button>
            )}
            <button
              type="button"
              className="button secondary"
              onClick={async () => {
                if (firebaseUser?.authType === 'firebase') {
                  await reloadFirebaseUser().catch(() => {});
                }
                await onRefreshAuth();
                await onRefreshSettings?.();
              }}
            >
              Refresh Status
            </button>
            <button type="button" className="button primary" onClick={onLogout}>
              <LogOut size={14} /> Sign Out
            </button>
          </div>
        </section>

        <section className="panel" style={{ borderColor: 'var(--warn-border)' }}>
          <div className="panel-header">
            <div>
              <h2>Reset Creations for Fresh Channel</h2>
              <p>Wipes all old drafts, scripts, rendered videos, trends, and campaigns while keeping your login &amp; AI settings.</p>
            </div>
          </div>
          <div className="auth-form" style={{ marginTop: 12 }}>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={resetChannelsToo}
                onChange={(e) => setResetChannelsToo(e.target.checked)}
              />
              <span>Also remove existing channels &amp; start a new channel type</span>
            </label>
            {!confirmResetStep ? (
              <button
                type="button"
                className="button danger-soft"
                disabled={busy}
                onClick={() => setConfirmResetStep(true)}
              >
                <Trash2 size={14} /> Reset All Creations (Fresh Start)
              </button>
            ) : (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="danger-btn"
                  disabled={busy}
                  onClick={async () => {
                    await onResetCreations(resetChannelsToo);
                    setConfirmResetStep(false);
                  }}
                >
                  Confirm Reset Now
                </button>
                <button type="button" className="button secondary" onClick={() => setConfirmResetStep(false)}>
                  Cancel
                </button>
              </div>
            )}
          </div>
        </section>

        <section className="panel danger-zone">
          <div className="panel-header">
            <div>
              <h2>Delete Account &amp; Data</h2>
              <p>Permanently removes your channels, scripts, rendered videos, and login account.</p>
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
              type="button"
              className="danger-btn"
              disabled={confirmText !== 'DELETE MY ACCOUNT'}
              onClick={handleDeleteAccount}
            >
              Permanently Delete My Account
            </button>
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Daily 10:00 AM IST Cloud Reports</h2>
              <p>
                Automatically builds and saves a daily channel digest every morning at 10:00 AM IST directly inside Studio (zero SMTP server needed; optional Resend/SMTP supported when configured).
              </p>
            </div>
            <span className="status-text ok">
              {settings?.report_delivery_mode === 'resend'
                ? 'Resend Email'
                : settings?.report_delivery_mode === 'smtp'
                  ? 'SMTP Server'
                  : 'In-App Cloud Digest (No SMTP)'}
            </span>
          </div>
          <div className="form-grid" style={{ marginTop: 12 }}>
            <label>
              Optional Email Address (optional for In-App Digest)
              <input
                type="email"
                value={reportEmail}
                onChange={(e) => setReportEmail(e.target.value)}
                placeholder="you@example.com (optional)"
              />
            </label>
            <label>
              AI Routing Mode
              <select value={normalizeRoutingMode(routingMode)} onChange={(e) => setRoutingMode(e.target.value)}>
                {ROUTING_MODE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="checkbox-row" style={{ marginBottom: 12 }}>
            <input
              type="checkbox"
              checked={dailyReportEnabled}
              onChange={(e) => setDailyReportEnabled(e.target.checked)}
            />
            <span>Enable automatic 10:00 AM IST daily digest</span>
          </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="button primary sm"
              disabled={busy}
              onClick={() =>
                act(
                  () =>
                    api('/settings', {
                      method: 'PATCH',
                      body: JSON.stringify({
                        report_email: reportEmail.trim(),
                        daily_report_enabled: dailyReportEnabled,
                        routing_mode: routingMode,
                      }),
                    }),
                  'Report & routing settings saved',
                )
              }
            >
              Save Report &amp; Routing
            </button>
            <button
              type="button"
              className="button secondary sm"
              disabled={reportBusy}
              onClick={async () => {
                setReportBusy(true);
                try {
                  const digest = await api('/reports/daily/preview', { method: 'POST', body: JSON.stringify({}) });
                  setReportPreview(digest);
                } catch (err) {
                  setError?.(err.message);
                } finally {
                  setReportBusy(false);
                }
              }}
            >
              Preview Today&apos;s Digest
            </button>
            <button
              type="button"
              className="button secondary sm"
              disabled={reportBusy}
              onClick={async () => {
                setReportBusy(true);
                try {
                  const res = await api('/reports/daily/send', {
                    method: 'POST',
                    body: JSON.stringify({ recipient_email: reportEmail.trim(), force: true }),
                  });
                  if (res?.digest) {
                    setReportPreview(res.digest);
                  }
                  showToast?.(
                    res?.provider === 'in_app'
                      ? 'Today’s Cloud Digest generated and saved inside Studio!'
                      : res?.status === 'sent'
                        ? 'Daily report email dispatched!'
                        : `Report status: ${res?.status}`,
                  );
                  const hist = await api('/reports/daily').catch(() => ({ reports: [] }));
                  setReportHistory(hist.reports || []);
                } catch (err) {
                  setError?.(err.message);
                } finally {
                  setReportBusy(false);
                }
              }}
            >
              <Mail size={13} />{' '}
              {settings?.report_delivery_mode === 'in_app' || !settings?.report_delivery_mode
                ? 'Generate & Save Digest Now'
                : 'Send Now'}
            </button>
          </div>
          {reportPreview && (
            <div className="draft-detail-box" style={{ marginTop: 12 }}>
              <b style={{ fontSize: 13 }}>
                Digest Preview ({reportPreview.reportDate || reportPreview.report_date} IST) · Published:{' '}
                {reportPreview.publishedCount ?? reportPreview.published_count ?? 0} · Ready:{' '}
                {reportPreview.readyCount ?? reportPreview.rendered_count ?? 0} · Failed:{' '}
                {reportPreview.failedJobsCount ?? reportPreview.failed_count ?? 0}
              </b>
              {reportPreview.subject && <div className="meta-line">{reportPreview.subject}</div>}
              {reportPreview.textBody && (
                <pre className="mono-snippet" style={{ maxHeight: 180 }}>
                  {reportPreview.textBody}
                </pre>
              )}
            </div>
          )}
          {reportHistory.length > 0 && (
            <div className="checklist" style={{ marginTop: 12 }}>
              {reportHistory.slice(0, 6).map((rp) => {
                const statusVal = rp.delivery_status || rp.status || 'pending';
                const parsedSummary = rp.summary || {};
                const canExpand = Boolean(parsedSummary.textBody);
                return (
                  <div
                    className="checklist-item"
                    key={rp.id}
                    style={{ cursor: canExpand ? 'pointer' : 'default' }}
                    onClick={() => {
                      if (!canExpand) return;
                      setReportPreview({
                        reportDate: rp.report_date,
                        publishedCount: parsedSummary.publishedCount ?? 0,
                        readyCount: parsedSummary.readyCount ?? 0,
                        failedJobsCount: parsedSummary.failedJobsCount ?? 0,
                        subject: rp.subject,
                        textBody: parsedSummary.textBody,
                      });
                    }}
                  >
                    <span>
                      <b>{rp.report_date}</b> →{' '}
                      {rp.delivery_provider === 'in_app' ? 'In-App Cloud Digest' : rp.recipient_email}
                      {canExpand ? ' · Click to view' : ''}
                    </span>
                    <span className={`status-text ${statusVal === 'sent' ? 'ok' : statusVal === 'failed' ? 'err' : 'info'}`}>
                      {statusVal}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
      )}
    </div>
  );
}

/* ============================================================================
   6. VOICEOVER TESTER & ANIMATED CHARACTER / AI TRAINING STUDIO
   ============================================================================ */

function VoiceoverCheckerWidget({ defaultVoice = 'Kore', defaultEffect = 'studio', compact = false }) {
  const [sampleText, setSampleText] = useState(
    'Here is how your AI presenter delivers clear, studio-mastered voiceover for every detail scene.',
  );
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState('');
  const [audioUrl, setAudioUrl] = useState('');
  const [lastMeta, setLastMeta] = useState(null);
  const audioRef = useRef(null);

  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  async function runVoiceCheck() {
    setTesting(true);
    setTestError('');
    try {
      const res = await api('/ai/tts/preview', {
        method: 'POST',
        body: JSON.stringify({
          text: sampleText,
          tts_voice: defaultVoice,
          tts_effect: defaultEffect,
        }),
      });
      const binary = atob(res.audio_base64 || '');
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: res.audio_mime || 'audio/wav' });
      const nextUrl = URL.createObjectURL(blob);
      setAudioUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
      setLastMeta({
        voice: res.tts_voice || defaultVoice,
        effect: res.tts_effect || defaultEffect,
        duration: res.duration_seconds || 0,
      });
      setTimeout(() => {
        try {
          audioRef.current?.play?.().catch(() => {});
        } catch {
          // autoplay prevented by browser policy
        }
      }, 60);
    } catch (err) {
      setTestError(err.message || 'Voiceover preview failed.');
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="voice-check-card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Headphones size={15} style={{ color: 'var(--accent)' }} />
          <b style={{ fontSize: 13 }}>Check Voiceover &amp; Mastering Effect</b>
          <span className="meta-line" style={{ margin: 0 }}>
            Voice: {defaultVoice} · Effect: {TTS_EFFECT_OPTIONS.find((x) => x.id === defaultEffect)?.label || defaultEffect}
          </span>
        </div>
        <button
          type="button"
          className="button secondary sm"
          disabled={testing || sampleText.trim().length < 3}
          onClick={runVoiceCheck}
        >
          {testing ? <LoaderCircle size={13} className="spin" /> : <Volume2 size={13} />}
          {testing ? 'Mastering…' : 'Check Voiceover & Effect'}
        </button>
      </div>

      {!compact && (
        <input
          value={sampleText}
          onChange={(e) => setSampleText(e.target.value)}
          placeholder="Type a line to hear how this speaker and mastering effect sound…"
        />
      )}

      {testError && (
        <div className="error-banner" style={{ margin: 0 }}>
          <AlertTriangle size={14} />
          <span>{testError}</span>
        </div>
      )}

      {audioUrl && (
        <div style={{ display: 'grid', gap: 6 }}>
          <audio ref={audioRef} className="voice-audio-player" controls src={audioUrl} />
          {lastMeta && (
            <div className="meta-line" style={{ margin: 0 }}>
              Mastered {lastMeta.duration}s clip · {lastMeta.voice} · {lastMeta.effect}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CharacterStagePreview({
  design = DEFAULT_CHARACTER_DESIGN,
  sampleLine = '',
  sampleTerm = '',
  sampleExample = '',
}) {
  const [animating, setAnimating] = useState(true);
  const [poseIndex, setPoseIndex] = useState(1);

  useEffect(() => {
    if (!animating) return;
    const id = setInterval(() => {
      setPoseIndex((p) => (p + 1) % 4);
    }, 340);
    return () => clearInterval(id);
  }, [animating]);

  const d = { ...DEFAULT_CHARACTER_DESIGN, ...(design || {}) };
  const bobY = poseIndex === 1 ? -8 : poseIndex === 2 ? -4 : poseIndex === 3 ? -2 : 0;
  const headTilt = poseIndex === 1 ? -1.8 : poseIndex === 2 ? 1.5 : 0;
  const isBlinking = poseIndex === 3;
  const displayHeadline = (sampleLine || 'Today we break down 3 simple steps any creator can start using right away.').slice(0, 115);
  const displayTerm = (sampleTerm || 'Real-World AI Breakdown').slice(0, 48);
  const displayExample = (
    sampleExample || 'Real-world takeaway: pair short spoken hooks with an animated stage example so viewers stay until the end.'
  ).slice(0, 145);

  return (
    <div className="character-preview-shell">
      <div className="character-stage-frame" aria-label={`Live animated character preview for ${d.characterName}`}>
        <svg viewBox="0 0 1080 1920" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="charStudioBg" x1="0" y1="0" x2="0.8" y2="1">
              <stop offset="0%" stopColor={d.bgColor || '#0f172a'} />
              <stop offset="100%" stopColor="#04060d" />
            </linearGradient>
            <radialGradient id="charStageGlow" cx="50%" cy="62%" r="54%">
              <stop offset="0%" stopColor={d.accentColor || '#38bdf8'} stopOpacity="0.22" />
              <stop offset="100%" stopColor={d.bgColor || '#0f172a'} stopOpacity="0" />
            </radialGradient>
          </defs>

          <rect width="1080" height="1920" fill="url(#charStudioBg)" />
          <rect width="1080" height="1920" fill="url(#charStageGlow)" />
          <g stroke="#ffffff" strokeOpacity="0.045" strokeWidth="1">
            <line x1="180" y1="0" x2="180" y2="1920" />
            <line x1="540" y1="0" x2="540" y2="1920" />
            <line x1="900" y1="0" x2="900" y2="1920" />
            <line x1="0" y1="480" x2="1080" y2="480" />
            <line x1="0" y1="960" x2="1080" y2="960" />
            <line x1="0" y1="1440" x2="1080" y2="1440" />
          </g>

          {/* Upper-Stage Term & Relevant Example Board */}
          <rect
            x="72"
            y="148"
            width="936"
            height="692"
            rx="28"
            fill="#090d16"
            fillOpacity="0.90"
            stroke={d.accentColor || '#38bdf8'}
            strokeOpacity="0.52"
            strokeWidth="2.5"
          />
          <rect x="72" y="148" width="936" height="72" rx="28" fill={d.accentColor || '#38bdf8'} fillOpacity="0.14" />
          <line x1="72" y1="220" x2="1008" y2="220" stroke={d.accentColor || '#38bdf8'} strokeOpacity="0.30" strokeWidth="1.5" />
          <circle cx="114" cy="184" r="7" fill={d.accentColor || '#38bdf8'} />
          <text
            x="134"
            y="193"
            fill={d.accentColor || '#38bdf8'}
            fontFamily="Noto Sans, DejaVu Sans, sans-serif"
            fontSize="24"
            fontWeight="700"
            letterSpacing="1.6"
          >
            KEY TERM &amp; EXAMPLE · SCENE 01 / 04
          </text>
          <rect
            x="816"
            y="179"
            width={96 + poseIndex * 24}
            height="10"
            rx="5"
            fill={d.accentColor || '#38bdf8'}
            fillOpacity="0.72"
          />
          <foreignObject x="116" y="242" width="848" height="320">
            <div
              xmlns="http://www.w3.org/1999/xhtml"
              style={{
                display: 'grid',
                gap: '14px',
                fontFamily: 'Plus Jakarta Sans, DM Sans, sans-serif',
              }}
            >
              <div style={{ color: '#ffffff', fontSize: '42px', fontWeight: 800, lineHeight: 1.2 }}>
                {displayTerm}
              </div>
              <div style={{ color: '#cbd5e1', fontSize: '32px', fontWeight: 500, lineHeight: 1.35 }}>
                {displayHeadline}
              </div>
            </div>
          </foreignObject>

          {/* Highlighted Relevant Example Card */}
          <rect
            x="108"
            y="588"
            width="864"
            height="218"
            rx="18"
            fill={d.accentColor || '#38bdf8'}
            fillOpacity="0.10"
            stroke={d.accentColor || '#38bdf8'}
            strokeOpacity="0.32"
            strokeWidth="1.5"
          />
          <rect x="108" y="588" width="10" height="218" rx="5" fill={d.accentColor || '#38bdf8'} />
          <text
            x="142"
            y="630"
            fill={d.accentColor || '#38bdf8'}
            fontFamily="Noto Sans, DejaVu Sans, sans-serif"
            fontSize="22"
            fontWeight="700"
            letterSpacing="1.5"
          >
            RELEVANT EXAMPLE
          </text>
          <foreignObject x="142" y="646" width="800" height="145">
            <div
              xmlns="http://www.w3.org/1999/xhtml"
              style={{
                color: '#f8fafc',
                fontFamily: 'Plus Jakarta Sans, DM Sans, sans-serif',
                fontSize: '29px',
                fontWeight: 600,
                lineHeight: 1.32,
              }}
            >
              {displayExample}
            </div>
          </foreignObject>

          {/* Animated Character */}
          <g transform={`translate(540, ${1180 + bobY})`}>
            <ellipse cx="0" cy="315" rx="220" ry="30" fill="#020617" opacity="0.55" />

            {/* Left arm */}
            {poseIndex === 2 ? (
              <>
                <path d="M -118 145 Q -198 125 -208 42" fill="none" stroke={d.outfitColor} strokeWidth="48" strokeLinecap="round" />
                <circle cx="-210" cy="28" r="26" fill={d.skinTone} />
              </>
            ) : (
              <>
                <path d="M -118 145 Q -184 180 -178 260" fill="none" stroke={d.outfitColor} strokeWidth="48" strokeLinecap="round" />
                <circle cx="-176" cy="264" r="25" fill={d.skinTone} />
              </>
            )}

            {/* Right arm */}
            {poseIndex === 1 ? (
              <>
                <path d="M 118 145 Q 198 115 215 10" fill="none" stroke={d.outfitColor} strokeWidth="48" strokeLinecap="round" />
                <circle cx="218" cy="-4" r="26" fill={d.skinTone} />
                <path d="M 218 -14 L 222 -52" stroke={d.skinTone} strokeWidth="15" strokeLinecap="round" />
              </>
            ) : poseIndex === 2 ? (
              <>
                <path d="M 118 145 Q 204 128 228 36" fill="none" stroke={d.outfitColor} strokeWidth="48" strokeLinecap="round" />
                <circle cx="230" cy="22" r="27" fill={d.skinTone} />
                <path d="M 225 6 L 246 -28" stroke={d.skinTone} strokeWidth="14" strokeLinecap="round" />
              </>
            ) : (
              <>
                <path d="M 118 145 Q 186 175 182 260" fill="none" stroke={d.outfitColor} strokeWidth="48" strokeLinecap="round" />
                <circle cx="180" cy="264" r="25" fill={d.skinTone} />
              </>
            )}

            {/* Torso */}
            <path d="M -154 310 L -132 142 Q -122 104 -60 96 L 60 96 Q 122 104 132 142 L 154 310 Z" fill={d.outfitColor} />
            <path d="M -46 96 L 0 198 L 46 96 Z" fill="#f8fafc" opacity="0.92" />
            <path d="M -78 100 L -24 205 L -62 214 Z" fill={d.accentColor} opacity="0.9" />
            <path d="M 78 100 L 24 205 L 62 214 Z" fill={d.accentColor} opacity="0.9" />
            {d.accessories === 'collar_mic' && (
              <g transform="translate(46, 178)">
                <rect x="-10" y="-16" width="20" height="32" rx="6" fill="#0f172a" stroke={d.accentColor} strokeWidth="3" />
                <circle cx="0" cy="-4" r="3.5" fill="#22c55e" />
              </g>
            )}

            {/* Neck */}
            <rect x="-28" y="42" width="56" height="72" rx="24" fill={d.skinTone} />

            {/* Head */}
            <g transform={`rotate(${headTilt} 0 -10)`}>
              {d.hairStyle === 'wavy' && (
                <path
                  d="M -98 -28 Q -114 45 -86 105 L 86 105 Q 114 45 98 -28 Q 92 -118 0 -122 Q -92 -118 -98 -28 Z"
                  fill={d.hairColor}
                />
              )}
              {d.hairStyle === 'bun' && (
                <>
                  <circle cx="0" cy="-126" r="42" fill={d.hairColor} />
                  <ellipse cx="0" cy="-35" rx="92" ry="86" fill={d.hairColor} />
                </>
              )}
              {d.hairStyle === 'spiky' && <ellipse cx="0" cy="-36" rx="90" ry="82" fill={d.hairColor} />}
              {d.hairStyle === 'hijab' && (
                <path
                  d="M -102 -20 Q -112 78 -78 135 L 78 135 Q 112 78 102 -20 Q 94 -120 0 -122 Q -94 -120 -102 -20 Z"
                  fill={d.accentColor}
                />
              )}
              {(d.hairStyle === 'short' || !d.hairStyle) && (
                <ellipse cx="0" cy="-42" rx="90" ry="76" fill={d.hairColor} />
              )}

              <circle cx="-82" cy="-4" r="18" fill={d.skinTone} />
              <circle cx="82" cy="-4" r="18" fill={d.skinTone} />
              <rect x="-78" y="-92" width="156" height="170" rx="74" fill={d.skinTone} />
              <ellipse cx="-48" cy="14" rx="15" ry="8" fill="#fb7185" opacity="0.22" />
              <ellipse cx="48" cy="14" rx="15" ry="8" fill="#fb7185" opacity="0.22" />

              {/* Eyebrows & Eyes */}
              <path
                d={`M -46 ${poseIndex === 1 || poseIndex === 2 ? -35 : -31} Q -28 ${poseIndex === 1 || poseIndex === 2 ? -43 : -39} -12 ${poseIndex === 1 || poseIndex === 2 ? -35 : -31}`}
                fill="none"
                stroke="#0f172a"
                strokeWidth="6"
                strokeLinecap="round"
              />
              <path
                d={`M 12 ${poseIndex === 1 || poseIndex === 2 ? -35 : -31} Q 28 ${poseIndex === 1 || poseIndex === 2 ? -43 : -39} 46 ${poseIndex === 1 || poseIndex === 2 ? -35 : -31}`}
                fill="none"
                stroke="#0f172a"
                strokeWidth="6"
                strokeLinecap="round"
              />
              {isBlinking ? (
                <>
                  <path d="M -42 -12 Q -28 -4 -14 -12" fill="none" stroke="#0f172a" strokeWidth="5.5" strokeLinecap="round" />
                  <path d="M 14 -12 Q 28 -4 42 -12" fill="none" stroke="#0f172a" strokeWidth="5.5" strokeLinecap="round" />
                </>
              ) : (
                <>
                  <ellipse cx="-28" cy="-12" rx="12" ry="14" fill="#ffffff" />
                  <ellipse cx="28" cy="-12" rx="12" ry="14" fill="#ffffff" />
                  <circle cx={poseIndex === 1 ? -26 : -28} cy="-13" r="7.5" fill="#0f172a" />
                  <circle cx={poseIndex === 1 ? 30 : 28} cy="-13" r="7.5" fill="#0f172a" />
                  <circle cx="-31" cy="-17" r="2.8" fill="#ffffff" />
                  <circle cx="25" cy="-17" r="2.8" fill="#ffffff" />
                </>
              )}

              {/* Talking Mouth */}
              {poseIndex === 0 && (
                <path d="M -24 28 Q 0 42 24 28" fill="none" stroke="#1e293b" strokeWidth="5.5" strokeLinecap="round" />
              )}
              {poseIndex === 1 && (
                <>
                  <ellipse cx="0" cy="32" rx="16" ry="12" fill="#7f1d1d" stroke="#1e293b" strokeWidth="4" />
                  <path d="M -10 27 Q 0 24 10 27" stroke="#f8fafc" strokeWidth="3.5" strokeLinecap="round" />
                </>
              )}
              {poseIndex === 2 && (
                <>
                  <ellipse cx="0" cy="33" rx="20" ry="15" fill="#7f1d1d" stroke="#1e293b" strokeWidth="4" />
                  <path d="M -13 27 Q 0 24 13 27" stroke="#f8fafc" strokeWidth="3.5" strokeLinecap="round" />
                  <ellipse cx="0" cy="40" rx="10" ry="5" fill="#f87171" />
                </>
              )}
              {poseIndex === 3 && (
                <ellipse cx="0" cy="31" rx="13" ry="7" fill="#7f1d1d" stroke="#1e293b" strokeWidth="4" />
              )}

              {/* Front hair */}
              {d.hairStyle === 'wavy' && (
                <path d="M -88 -36 Q -42 -106 8 -96 Q 68 -102 88 -34 Q 54 -62 0 -54 Q -52 -64 -88 -36 Z" fill={d.hairColor} />
              )}
              {d.hairStyle === 'bun' && (
                <path d="M -84 -32 Q -38 -96 0 -86 Q 42 -96 84 -32 Q 44 -58 0 -54 Q -46 -58 -84 -32 Z" fill={d.hairColor} />
              )}
              {d.hairStyle === 'spiky' && (
                <path d="M -88 -26 L -74 -92 L -36 -74 L -8 -124 L 24 -76 L 68 -108 L 88 -26 Q 44 -58 0 -54 Q -46 -58 -88 -26 Z" fill={d.hairColor} />
              )}
              {d.hairStyle === 'hijab' && (
                <path d="M -86 -20 Q -74 -100 0 -104 Q 74 -100 86 -20 Q 52 -58 0 -58 Q -52 -58 -86 -20 Z" fill={d.accentColor} />
              )}
              {(d.hairStyle === 'short' || !d.hairStyle) && (
                <path d="M -84 -30 Q -52 -96 4 -94 Q 62 -92 84 -30 Q 44 -56 0 -52 Q -46 -56 -84 -30 Z" fill={d.hairColor} />
              )}

              {/* Glasses / Headset */}
              {d.accessories === 'glasses' && (
                <g fill="none" stroke="#e2e8f0" strokeWidth="5">
                  <rect x="-56" y="-29" width="48" height="34" rx="10" fill="#38bdf8" fillOpacity="0.1" />
                  <rect x="8" y="-29" width="48" height="34" rx="10" fill="#38bdf8" fillOpacity="0.1" />
                  <line x1="-8" y1="-14" x2="8" y2="-14" />
                </g>
              )}
              {d.accessories === 'headset' && (
                <g>
                  <path d="M -88 -16 A 90 96 0 0 1 88 -16" fill="none" stroke={d.accentColor} strokeWidth="11" strokeLinecap="round" />
                  <rect x="-98" y="-28" width="22" height="48" rx="10" fill="#1e293b" stroke={d.accentColor} strokeWidth="4" />
                  <rect x="76" y="-28" width="22" height="48" rx="10" fill="#1e293b" stroke={d.accentColor} strokeWidth="4" />
                  <path d="M 86 14 Q 62 46 22 42" fill="none" stroke="#cbd5e1" strokeWidth="5" strokeLinecap="round" />
                  <circle cx="18" cy="42" r="7" fill={d.accentColor} />
                </g>
              )}
            </g>
          </g>

          {/* Bottom Presenter Label */}
          <rect
            x="140"
            y="1456"
            width="800"
            height="52"
            rx="12"
            fill="#090d16"
            fillOpacity="0.88"
            stroke={d.accentColor || '#38bdf8'}
            strokeOpacity="0.45"
            strokeWidth="1.5"
          />
          <circle cx="174" cy="1482" r="7" fill={d.accentColor || '#38bdf8'} />
          <text x="196" y="1490" fill="#e2e8f0" fontFamily="Noto Sans, DejaVu Sans, sans-serif" fontSize="22" fontWeight="600">
            {(d.characterName || 'Alex').slice(0, 18)}
            {d.roleTitle ? ` · ${d.roleTitle.slice(0, 20)}` : ''} · Confident · Explaining
          </text>

          {/* Live Script Captions Preview */}
          <foreignObject x="110" y="1600" width="860" height="150">
            <div
              xmlns="http://www.w3.org/1999/xhtml"
              style={{
                textAlign: 'center',
                fontFamily: 'Plus Jakarta Sans, DM Sans, sans-serif',
                fontSize: '42px',
                fontWeight: 800,
                lineHeight: 1.25,
                color: '#ffffff',
                textShadow: '0 4px 12px rgba(0, 0, 0, 0.9)',
              }}
            >
              <span style={{ color: '#fbbf24' }}>{displayHeadline.split(' ').slice(0, 5).join(' ')}</span>{' '}
              {displayHeadline.split(' ').slice(5, 11).join(' ')}
            </div>
          </foreignObject>
        </svg>
      </div>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" className="button secondary sm" onClick={() => setAnimating((v) => !v)}>
          {animating ? <Pause size={13} /> : <Play size={13} />}
          {animating ? 'Pause Motion' : 'Animate Character'}
        </button>
        <span className="meta-line" style={{ margin: 0 }}>
          Pose {poseIndex + 1}/4
        </span>
      </div>
    </div>
  );
}

function AiTrainingAndCharactersPage({ trainingData, settings, channels, act, busy, setError, showToast }) {
  const [trainingTab, setTrainingTab] = useState('characters'); // 'characters' | 'rag' | 'dataset'
  const profiles = trainingData?.profiles || [];
  const presets = trainingData?.presets || [];
  const activeProfileId = trainingData?.active_training_profile_id ?? settings?.active_training_profile_id ?? null;

  const [editingId, setEditingId] = useState(null);
  const [name, setName] = useState('Creator Explainer Studio');
  const [targetType, setTargetType] = useState('character_and_script');
  const [baseProvider, setBaseProvider] = useState(settings?.llm_provider || 'gemini');
  const [baseModel, setBaseModel] = useState(settings?.ollama_model || '');
  const [systemInstructions, setSystemInstructions] = useState(
    'Speak like a trusted human teacher. Start with a concrete relatable question, explain numbers cleanly on stage, and avoid vague buzzwords.',
  );
  const [styleRules, setStyleRules] = useState(
    'Keep spoken sentences concise (10-18 words). Use animated character scenes whenever explaining steps, rules, or comparisons.',
  );
  const [examples, setExamples] = useState([
    {
      user_prompt: 'Why 80% of beginners quit coding in week 2',
      ideal_output:
        'Stop memorizing syntax on day one. Here are the two small daily habits that keep beginners building real projects.',
    },
  ]);
  const [characterDesign, setCharacterDesign] = useState({ ...DEFAULT_CHARACTER_DESIGN });
  const [setActiveOnSave, setSetActiveOnSave] = useState(true);

  const [autoGoal, setAutoGoal] = useState('');
  const [autoBusy, setAutoBusy] = useState(false);
  const [ollamaModelName, setOllamaModelName] = useState('');
  const [trainingOllamaBusy, setTrainingOllamaBusy] = useState(false);
  const [sampleHeadline, setSampleHeadline] = useState(
    'No messy stock pictures: when explaining concepts, your animated character takes the stage.',
  );
  const [sampleTerm, setSampleTerm] = useState('Real-World AI Breakdown');
  const [sampleExample, setSampleExample] = useState(
    'Real-world takeaway: pair short spoken hooks with a clear on-stage example so viewers stay until the end.',
  );

  function loadProfileIntoEditor(profile) {
    setEditingId(profile.id);
    setName(profile.name || 'Trained Profile');
    setTargetType(profile.target_type || 'character_and_script');
    setBaseProvider(profile.base_provider || 'gemini');
    setBaseModel(profile.base_model || '');
    setSystemInstructions(profile.system_instructions || '');
    setStyleRules(profile.style_rules || '');
    setExamples(Array.isArray(profile.sample_examples) && profile.sample_examples.length ? profile.sample_examples : []);
    setCharacterDesign({ ...DEFAULT_CHARACTER_DESIGN, ...(profile.character_design || {}) });
    setOllamaModelName(
      profile.ollama_custom_model ||
        `creator-${(profile.character_design?.characterName || 'host').toLowerCase().replace(/[^a-z0-9]/g, '')}-v1`,
    );
  }

  function resetToNewProfile() {
    setEditingId(null);
    setName('New Character & Script Profile');
    setTargetType('character_and_script');
    setBaseProvider(settings?.llm_provider || 'gemini');
    setBaseModel(settings?.ollama_model || '');
    setSystemInstructions('');
    setStyleRules('');
    setExamples([{ user_prompt: '', ideal_output: '' }]);
    setCharacterDesign({ ...DEFAULT_CHARACTER_DESIGN });
    setOllamaModelName('');
  }

  function updateDesign(patch) {
    setCharacterDesign((prev) => ({ ...prev, ...patch }));
  }

  async function runAutoDesign(e) {
    e.preventDefault();
    if (autoGoal.trim().length < 4) return;
    setAutoBusy(true);
    try {
      const bp = await api('/training/profiles/auto-design', {
        method: 'POST',
        body: JSON.stringify({
          goal: autoGoal.trim(),
          target_type: targetType,
          provider: baseProvider,
        }),
      });
      if (bp) {
        setName(bp.name || name);
        setSystemInstructions(bp.system_instructions || '');
        setStyleRules(bp.style_rules || '');
        setExamples(Array.isArray(bp.sample_examples) ? bp.sample_examples : []);
        setCharacterDesign({ ...DEFAULT_CHARACTER_DESIGN, ...(bp.character_design || {}) });
        if (bp.sample_examples?.[0]?.ideal_output) {
          setSampleHeadline(bp.sample_examples[0].ideal_output);
        }
        showToast?.(`AI designed "${bp.character_design?.characterName || bp.name}" using ${bp.provider}:${bp.model}`);
      }
    } catch (err) {
      const msg = err?.message || 'Auto-design failed';
      setError?.(msg);
      showToast?.(msg);
    } finally {
      setAutoBusy(false);
    }
  }

  async function saveProfile(e) {
    e.preventDefault();
    const payload = {
      name,
      target_type: targetType,
      base_provider: baseProvider,
      base_model: baseModel,
      system_instructions: systemInstructions,
      style_rules: styleRules,
      sample_examples: examples.filter((ex) => ex.user_prompt.trim() || ex.ideal_output.trim()),
      character_design: characterDesign,
      set_active: setActiveOnSave,
    };
    const saved = await act(async () => {
      if (editingId) {
        return api(`/training/profiles/${editingId}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      }
      return api('/training/profiles', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    }, editingId ? 'AI training profile updated & activated' : 'New AI character & training profile saved!');
    if (saved?.id) {
      setEditingId(saved.id);
    }
  }

  async function runOllamaCustomCompile(profileId) {
    setTrainingOllamaBusy(true);
    try {
      const res = await act(
        () =>
          api(`/training/profiles/${profileId}/train-ollama`, {
            method: 'POST',
            body: JSON.stringify({
              base_model: baseModel || settings?.ollama_model || 'llama3.2:latest',
              custom_model_name:
                ollamaModelName ||
                `creator-${(characterDesign.characterName || 'host').toLowerCase().replace(/[^a-z0-9]/g, '')}-v1`,
            }),
          }),
        `Custom Ollama model built successfully!`,
      );
      if (res?.trained_model) {
        setOllamaModelName(res.trained_model);
      }
    } finally {
      setTrainingOllamaBusy(false);
    }
  }

  return (
    <div style={{ display: 'grid', gap: 18 }}>
      <div className="subtabs" style={{ marginBottom: 0 }}>
        <button
          type="button"
          className={`subtab ${trainingTab === 'characters' ? 'active' : ''}`}
          onClick={() => setTrainingTab('characters')}
        >
          Animated Characters &amp; Persona
        </button>
        <button
          type="button"
          className={`subtab ${trainingTab === 'rag' ? 'active' : ''}`}
          onClick={() => setTrainingTab('rag')}
        >
          RAG Knowledge Memory
        </button>
        <button
          type="button"
          className={`subtab ${trainingTab === 'dataset' ? 'active' : ''}`}
          onClick={() => setTrainingTab('dataset')}
        >
          QLoRA JSONL Fine-Tuning
        </button>
      </div>

      {trainingTab === 'rag' ? (
        <RagKnowledgeMemoryPanel channels={channels} act={act} busy={busy} setError={setError} showToast={showToast} />
      ) : trainingTab === 'dataset' ? (
        <QloraDatasetPanel channels={channels} trainingProfiles={profiles} act={act} busy={busy} setError={setError} showToast={showToast} />
      ) : (
      <div className="two-col">
        <div style={{ display: 'grid', gap: 16 }}>
          <form className="panel" onSubmit={runAutoDesign}>
            <div className="panel-header">
              <div>
                <h2>Auto-Design Character &amp; Train AI</h2>
                <p>Describe your channel host, tone, or explainer character and let AI design the full profile &amp; training examples.</p>
              </div>
            </div>

            <div className="auth-form" style={{ marginTop: 12 }}>
              <label>
                Describe what you want to train
                <input
                  value={autoGoal}
                  onChange={(e) => setAutoGoal(e.target.value)}
                  placeholder="e.g. Friendly Indian tech mentor with glasses who explains AI apps in simple daily tips"
                  minLength={4}
                  required
                />
              </label>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <button type="submit" className="button primary" disabled={busy || autoBusy || autoGoal.trim().length < 4}>
                  {autoBusy ? <LoaderCircle size={14} className="spin" /> : <Wand2 size={14} />}
                  {autoBusy ? 'Designing Profile…' : 'Auto-Design with AI'}
                </button>
                <button type="button" className="button secondary" onClick={resetToNewProfile}>
                  <Plus size={14} /> Blank Profile
                </button>
              </div>
            </div>

            {presets.length > 0 && (
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border-subtle)' }}>
                <div className="meta-line" style={{ marginBottom: 8, fontWeight: 600 }}>
                  Quick Character Starter Presets
                </div>
                <div className="preset-row">
                  {presets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className={`preset-btn ${characterDesign.characterName === p.design?.characterName ? 'active' : ''}`}
                      onClick={() => updateDesign(p.design)}
                    >
                      <span className="preset-swatch" style={{ background: p.design?.outfitColor || '#1d4ed8' }} />
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </form>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Saved Trained Profiles ({profiles.length})</h2>
                <p>Click any trained persona &amp; animated character to edit, set global default, or compile to Ollama.</p>
              </div>
            </div>

            {profiles.length > 0 ? (
              <div className="training-profile-list">
                {profiles.map((prof) => {
                  const isActive = activeProfileId === prof.id;
                  const boundChannels = channels.filter((ch) => ch.training_profile_id === prof.id);
                  return (
                    <article
                      key={prof.id}
                      className={`training-profile-card ${isActive ? 'active' : ''}`}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, flexWrap: 'wrap' }}>
                        <div>
                          <b style={{ fontSize: 14.5 }}>{prof.name}</b>
                          <div className="meta-line">
                            Character: <b>{prof.character_design?.characterName}</b> ({prof.character_design?.roleTitle}) · Mode:{' '}
                            {prof.character_design?.presenterMode || 'auto'}
                          </div>
                          {prof.ollama_custom_model && (
                            <div className="meta-line">Custom Ollama Model: <code>{prof.ollama_custom_model}</code></div>
                          )}
                          {boundChannels.length > 0 && (
                            <div className="meta-line">
                              Used by channels: {boundChannels.map((ch) => ch.name).join(', ')}
                            </div>
                          )}
                        </div>
                        <span className={`status-text ${isActive ? 'ok' : ''}`}>
                          {isActive ? 'Active Default' : `${prof.sample_examples?.length || 0} examples`}
                        </span>
                      </div>
                      <div className="draft-actions">
                        <button type="button" className="button secondary sm" onClick={() => loadProfileIntoEditor(prof)}>
                          Edit Designer
                        </button>
                        {!isActive && (
                          <button
                            type="button"
                            className="button primary sm"
                            disabled={busy}
                            onClick={() =>
                              act(
                                () =>
                                  api('/settings', {
                                    method: 'PATCH',
                                    body: JSON.stringify({
                                      active_training_profile_id: prof.id,
                                      presenter_mode: prof.character_design?.presenterMode || 'auto',
                                    }),
                                  }),
                                `Set "${prof.name}" as Studio default`,
                              )
                            }
                          >
                            Set Default
                          </button>
                        )}
                        <button
                          type="button"
                          className="delete-link"
                          disabled={busy}
                          onClick={() =>
                            act(async () => {
                              const out = await api(`/training/profiles/${prof.id}`, { method: 'DELETE' });
                              if (editingId === prof.id) setEditingId(null);
                              return out;
                            }, 'Training profile deleted')
                          }
                        >
                          <Trash2 size={13} /> Delete
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <Empty
                icon={UserCheck}
                title="No trained profiles saved yet"
                body="Use the designer on the right or click Auto-Design above to train your first animated presenter & AI script profile."
              />
            )}
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Live Voiceover Studio Check</h2>
                <p>Preview your chosen speaker &amp; FFmpeg mastering filter before generating videos.</p>
              </div>
            </div>
            <VoiceoverCheckerWidget
              defaultVoice={settings?.tts_voice || 'Kore'}
              defaultEffect={settings?.tts_effect || 'studio'}
            />
          </section>
        </div>

        <form className="panel" onSubmit={saveProfile}>
          <div className="panel-header">
            <div>
              <h2>{editingId ? `Edit Profile #${editingId}` : 'Character & AI Behavior Designer'}</h2>
              <p>Customize the animated explainer character, stage colors, AI rules, and training examples.</p>
            </div>
          </div>

          <div style={{ marginTop: 14 }}>
            <CharacterStagePreview
              design={characterDesign}
              sampleLine={sampleHeadline}
              sampleTerm={sampleTerm}
              sampleExample={sampleExample}
            />
          </div>

          <div className="form-grid" style={{ marginTop: 12 }}>
            <label>
              Key term heading
              <input
                value={sampleTerm}
                onChange={(e) => setSampleTerm(e.target.value)}
                placeholder="e.g. Real-World AI Breakdown"
              />
            </label>
            <label>
              Preview script / caption line
              <input
                value={sampleHeadline}
                onChange={(e) => setSampleHeadline(e.target.value)}
                placeholder="Test how script & captions appear…"
              />
            </label>
          </div>
          <label style={{ marginTop: 8 }}>
            Preview RELEVANT EXAMPLE card text
            <input
              value={sampleExample}
              onChange={(e) => setSampleExample(e.target.value)}
              placeholder="Test how the highlighted Relevant Example box renders…"
            />
          </label>

          <div className="form-grid">
            <label>
              Training Profile Name
              <input value={name} onChange={(e) => setName(e.target.value)} required minLength={2} />
            </label>
            <label>
              Training Focus
              <select value={targetType} onChange={(e) => setTargetType(e.target.value)}>
                <option value="character_and_script">Character + Script Persona</option>
                <option value="character_design">Animated Character Design</option>
                <option value="writing_style">Script &amp; Hook Style</option>
                <option value="channel_persona">Channel Niche Expert</option>
              </select>
            </label>
            <label>
              Character Name
              <input
                value={characterDesign.characterName}
                onChange={(e) => updateDesign({ characterName: e.target.value })}
                required
              />
            </label>
            <label>
              Character Role Title
              <input
                value={characterDesign.roleTitle}
                onChange={(e) => updateDesign({ roleTitle: e.target.value })}
                placeholder="e.g. Tech Explainer"
              />
            </label>
            <label>
              Hair Style
              <select value={characterDesign.hairStyle} onChange={(e) => updateDesign({ hairStyle: e.target.value })}>
                <option value="short">Short Clean</option>
                <option value="wavy">Wavy Medium</option>
                <option value="bun">Top Bun</option>
                <option value="spiky">Spiky / Dynamic</option>
                <option value="hijab">Hijab Wrap</option>
              </select>
            </label>
            <label>
              Accessories
              <select value={characterDesign.accessories} onChange={(e) => updateDesign({ accessories: e.target.value })}>
                <option value="glasses">Studio Glasses</option>
                <option value="headset">Creator Headset Mic</option>
                <option value="collar_mic">Lapel Collar Mic</option>
                <option value="none">None</option>
              </select>
            </label>
            <label>
              Presenter Video Behavior
              <select
                value={characterDesign.presenterMode}
                onChange={(e) => updateDesign({ presenterMode: e.target.value })}
              >
                {PRESENTER_MODE_OPTIONS.map((pm) => (
                  <option key={pm.id} value={pm.id}>
                    {pm.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Base AI Engine
              <select value={baseProvider} onChange={(e) => setBaseProvider(e.target.value)}>
                <option value="gemini">Google Gemini (Free Tier)</option>
                <option value="ollama">Local Ollama</option>
              </select>
            </label>
          </div>

          <div className="color-grid">
            <div className="color-field">
              Skin Tone
              <div className="color-picker-row">
                <input type="color" value={characterDesign.skinTone} onChange={(e) => updateDesign({ skinTone: e.target.value })} />
                <span>{characterDesign.skinTone}</span>
              </div>
            </div>
            <div className="color-field">
              Hair Color
              <div className="color-picker-row">
                <input type="color" value={characterDesign.hairColor} onChange={(e) => updateDesign({ hairColor: e.target.value })} />
                <span>{characterDesign.hairColor}</span>
              </div>
            </div>
            <div className="color-field">
              Jacket / Outfit
              <div className="color-picker-row">
                <input type="color" value={characterDesign.outfitColor} onChange={(e) => updateDesign({ outfitColor: e.target.value })} />
                <span>{characterDesign.outfitColor}</span>
              </div>
            </div>
            <div className="color-field">
              Accent Glow
              <div className="color-picker-row">
                <input type="color" value={characterDesign.accentColor} onChange={(e) => updateDesign({ accentColor: e.target.value })} />
                <span>{characterDesign.accentColor}</span>
              </div>
            </div>
            <div className="color-field">
              Stage Backdrop
              <div className="color-picker-row">
                <input type="color" value={characterDesign.bgColor} onChange={(e) => updateDesign({ bgColor: e.target.value })} />
                <span>{characterDesign.bgColor}</span>
              </div>
            </div>
          </div>

          <div className="auth-form">
            <label>
              AI Persona &amp; System Instructions
              <textarea
                rows={3}
                value={systemInstructions}
                onChange={(e) => setSystemInstructions(e.target.value)}
                placeholder="Tell the AI who it is, what domain expertise it brings, and how the explainer character teaches viewers…"
              />
            </label>
            <label>
              Writing Style &amp; Scene Rules
              <textarea
                rows={2}
                value={styleRules}
                onChange={(e) => setStyleRules(e.target.value)}
                placeholder="e.g. Open with a surprising question, keep lines punchy, mark teaching/rule scenes as animated character…"
              />
            </label>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <b style={{ fontSize: 13 }}>Few-Shot Script Training Examples ({examples.length}/8)</b>
                {examples.length < 8 && (
                  <button
                    type="button"
                    className="button secondary sm"
                    onClick={() => setExamples((prev) => [...prev, { user_prompt: '', ideal_output: '' }])}
                  >
                    <Plus size={13} /> Add Example
                  </button>
                )}
              </div>
              <div style={{ display: 'grid', gap: 10 }}>
                {examples.map((ex, idx) => (
                  <div className="example-pair-card" key={idx}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <b style={{ fontSize: 12 }}>Example {idx + 1}</b>
                      <button
                        type="button"
                        className="delete-link"
                        onClick={() => setExamples((prev) => prev.filter((_, j) => j !== idx))}
                      >
                        Remove
                      </button>
                    </div>
                    <input
                      value={ex.user_prompt}
                      onChange={(e) =>
                        setExamples((prev) =>
                          prev.map((item, j) => (j === idx ? { ...item, user_prompt: e.target.value } : item)),
                        )
                      }
                      placeholder="Topic prompt (e.g. Explain compound interest in 30 seconds)"
                    />
                    <textarea
                      rows={2}
                      value={ex.ideal_output}
                      onChange={(e) =>
                        setExamples((prev) =>
                          prev.map((item, j) => (j === idx ? { ...item, ideal_output: e.target.value } : item)),
                        )
                      }
                      placeholder="Ideal hook & character explanation wording in your voice…"
                    />
                  </div>
                ))}
              </div>
            </div>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={setActiveOnSave}
                onChange={(e) => setSetActiveOnSave(e.target.checked)}
              />
              <span>Set as active Studio default when saved</span>
            </label>

            <button type="submit" className="button primary wide" disabled={busy || name.trim().length < 2}>
              <CheckCircle2 size={15} /> {editingId ? 'Save Trained Profile Updates' : 'Save & Activate Training Profile'}
            </button>

            {editingId && (settings?.ollama_configured || settings?.ollama_url) && (
              <div className="draft-detail-box" style={{ marginTop: 6 }}>
                <b style={{ fontSize: 13 }}>Optional: Compile Real Custom Ollama Model</b>
                <p className="meta-line" style={{ margin: 0 }}>
                  Builds a persistent Modelfile model on your connected Ollama server baked with these instructions and examples.
                </p>
                <div className="form-grid" style={{ margin: '4px 0' }}>
                  <label>
                    Base Ollama Model
                    <input
                      value={baseModel || settings?.ollama_model || ''}
                      onChange={(e) => setBaseModel(e.target.value)}
                      placeholder="llama3.2:latest"
                    />
                  </label>
                  <label>
                    New Custom Model Name
                    <input
                      value={ollamaModelName}
                      onChange={(e) => setOllamaModelName(e.target.value)}
                      placeholder="creator-alex-v1"
                    />
                  </label>
                </div>
                <button
                  type="button"
                  className="button secondary sm"
                  disabled={busy || trainingOllamaBusy}
                  onClick={() => runOllamaCustomCompile(editingId)}
                >
                  {trainingOllamaBusy ? <LoaderCircle size={13} className="spin" /> : <Sparkles size={13} />}
                  {trainingOllamaBusy ? 'Compiling in Ollama…' : 'Compile Custom Model on Ollama'}
                </button>
              </div>
            )}
          </div>
        </form>
      </div>
      )}
    </div>
  );
}

/* ============================================================================
   7. LONG-FORM 16:9, STORYTELLER SERIES, WORKERS, AI ROUTER, RAG & TEAM RBAC
   ============================================================================ */

function LongFormAndSeriesSection({
  channels,
  templates,
  settings,
  onOpenChannels,
  onDraftCreated,
  act,
  busy,
  showToast,
}) {
  const [channelId, setChannelId] = useState(channels[0]?.id ? String(channels[0].id) : '');
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [lfTopic, setLfTopic] = useState('');
  const [lfDuration, setLfDuration] = useState(480);
  const [lfLanguage, setLfLanguage] = useState('English');
  const [lfAudience, setLfAudience] = useState('Curated YouTube subscribers');
  const [lfTone, setLfTone] = useState('Insightful documentary');
  const [lfAutoRender, setLfAutoRender] = useState(false);

  const [episodes, setEpisodes] = useState([]);
  const [seriesTitle, setSeriesTitle] = useState('');
  const [seriesId, setSeriesId] = useState('');
  const [premise, setPremise] = useState('');
  const [epFormat, setEpFormat] = useState('long_form');
  const [epDuration, setEpDuration] = useState(300);
  const [epLanguage, setEpLanguage] = useState('Hinglish');
  const [charName, setCharName] = useState('Aarav');
  const [charRole, setCharRole] = useState('Lead Investigator');
  const [charVoice, setCharVoice] = useState('Charon');

  const [tplName, setTplName] = useState('');

  useEffect(() => {
    if (channels.length && !channelId) {
      setChannelId(String(channels[0].id));
    }
  }, [channels, channelId]);

  async function refreshEpisodes() {
    if (!channelId) return;
    const rows = await api(`/episodes?channel_id=${channelId}`).catch(() => []);
    setEpisodes(Array.isArray(rows) ? rows : []);
  }

  useEffect(() => {
    void refreshEpisodes();
  }, [channelId]);

  if (!channels.length) {
    return (
      <section className="panel">
        <Empty
          icon={Film}
          title="Add a channel first"
          body="Create a YouTube or Instagram channel before generating 16:9 Long-Form videos or Storyteller episodes."
          actionLabel="Add Channel"
          action={onOpenChannels}
        />
      </section>
    );
  }

  function applyTemplate(tid) {
    setSelectedTemplateId(tid);
    const tpl = templates.find((t) => String(t.id) === tid);
    if (!tpl) return;
    if (tpl.content_format === 'long_video') {
      setLfDuration(tpl.duration_seconds || 480);
    } else if (tpl.content_format === 'storyteller') {
      setEpDuration(tpl.duration_seconds || 300);
    }
    showToast?.(`Applied template: ${tpl.name} (${tpl.aspect_ratio})`);
  }

  async function submitLongForm(e) {
    e.preventDefault();
    const res = await act(async () => {
      const created = await api('/long-form/generate', {
        method: 'POST',
        body: JSON.stringify({
          channel_id: Number(channelId),
          topic: lfTopic,
          duration_seconds: Number(lfDuration),
          language: lfLanguage,
          audience: lfAudience,
          tone: lfTone,
        }),
      });
      if (lfAutoRender && created?.id) {
        await api(`/content/${created.id}/render`, {
          method: 'POST',
          body: JSON.stringify({
            include_narration: true,
            format_mode: 'long_form',
            aspect_ratio: '16:9',
            tts_effect: settings?.tts_effect || 'narrative',
            async: true,
          }),
        });
      }
      return created;
    }, '16:9 Long-Form video generated!');
    if (res?.id) {
      setLfTopic('');
      onDraftCreated?.();
    }
  }

  async function submitEpisode(e) {
    e.preventDefault();
    const res = await act(async () => {
      return api('/episodes/generate', {
        method: 'POST',
        body: JSON.stringify({
          channel_id: Number(channelId),
          series_id: seriesId || undefined,
          series_title: seriesTitle,
          premise,
          language: epLanguage,
          format_mode: epFormat,
          aspect_ratio: epFormat === 'long_form' ? '16:9' : '9:16',
          duration_seconds: Number(epDuration),
          characters: charName.trim()
            ? [{ name: charName.trim(), role: charRole.trim() || 'Host', voice_profile: charVoice, personality: 'Consistent series lead' }]
            : undefined,
        }),
      });
    }, 'Storyteller episode generated with continuity!');
    if (res?.episode_id) {
      setPremise('');
      await refreshEpisodes();
    }
  }

  const distinctSeries = Array.from(
    new Map(episodes.map((ep) => [ep.series_id, { series_id: ep.series_id, series_title: ep.series_title }])).values(),
  );

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Reusable Video Templates &amp; Channel Selection</h2>
            <p>Pick a preset 9:16 or 16:9 template or save your own duration &amp; presenter layout.</p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <select value={channelId} onChange={(e) => setChannelId(e.target.value)} style={{ width: 'auto', minWidth: 180 }}>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.platform})
                </option>
              ))}
            </select>
            <select value={selectedTemplateId} onChange={(e) => applyTemplate(e.target.value)} style={{ width: 'auto', minWidth: 200 }}>
              <option value="">Choose template ({templates.length})…</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} ({t.aspect_ratio} · {t.duration_seconds}s)
                </option>
              ))}
            </select>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
          <input
            value={tplName}
            onChange={(e) => setTplName(e.target.value)}
            placeholder="New template name (e.g. 12-Min Tech Deep Dive)"
            style={{ flex: 1, minWidth: 220 }}
          />
          <button
            type="button"
            className="button secondary sm"
            disabled={busy || tplName.trim().length < 2}
            onClick={() =>
              act(async () => {
                const res = await api('/templates', {
                  method: 'POST',
                  body: JSON.stringify({
                    name: tplName.trim(),
                    content_format: 'long_video',
                    aspect_ratio: '16:9',
                    duration_seconds: Number(lfDuration) || 480,
                    subtitle_style: 'Minimal',
                    presenter_mode: 'photo_first',
                  }),
                });
                setTplName('');
                return res;
              }, 'Custom video template saved')
            }
          >
            <Layers size={13} /> Save 16:9 Template
          </button>
        </div>
      </section>

      <div className="two-col">
        <form className="panel" onSubmit={submitLongForm}>
          <div className="panel-header">
            <div>
              <h2>Long-Form YouTube Video (16:9 · 5–40 Min)</h2>
              <p>Generates full script chapters, RAG-grounded insights, subtitles, and 1920×1080 thumbnail + MP4.</p>
            </div>
          </div>
          <div className="auth-form" style={{ marginTop: 12 }}>
            <label>
              Long-form video topic
              <input
                value={lfTopic}
                onChange={(e) => setLfTopic(e.target.value)}
                required
                minLength={3}
                placeholder="e.g. Complete Guide to Building Local AI Automations in 2026"
              />
            </label>
            <div className="form-grid" style={{ margin: 0 }}>
              <label>
                Target duration (seconds · 180–7200)
                <input
                  type="number"
                  min={180}
                  max={7200}
                  value={lfDuration}
                  onChange={(e) => setLfDuration(e.target.value)}
                />
              </label>
              <label>
                Language
                <select value={lfLanguage} onChange={(e) => setLfLanguage(e.target.value)}>
                  {['English', 'Hinglish', 'Hindi', 'Spanish'].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label>
                Target Audience
                <input value={lfAudience} onChange={(e) => setLfAudience(e.target.value)} />
              </label>
              <label>
                Tone
                <input value={lfTone} onChange={(e) => setLfTone(e.target.value)} />
              </label>
            </div>
            <label className="checkbox-row">
              <input type="checkbox" checked={lfAutoRender} onChange={(e) => setLfAutoRender(e.target.checked)} />
              <span>Start 16:9 MP4 &amp; thumbnail render immediately</span>
            </label>
            <button type="submit" className="button primary wide" disabled={busy || lfTopic.trim().length < 3}>
              <Film size={15} /> Generate 16:9 Long-Form Draft
            </button>
          </div>
        </form>

        <form className="panel" onSubmit={submitEpisode}>
          <div className="panel-header">
            <div>
              <h2>Episodic Storyteller Series</h2>
              <p>Remembers previous episodes, recaps, recurring characters &amp; future arcs across English or Hinglish.</p>
            </div>
          </div>
          <div className="auth-form" style={{ marginTop: 12 }}>
            {distinctSeries.length > 0 && (
              <label>
                Continue Existing Series (optional)
                <select
                  value={seriesId}
                  onChange={(e) => {
                    setSeriesId(e.target.value);
                    const found = distinctSeries.find((s) => s.series_id === e.target.value);
                    if (found) setSeriesTitle(found.series_title);
                  }}
                >
                  <option value="">Start a brand-new series…</option>
                  {distinctSeries.map((s) => (
                    <option key={s.series_id} value={s.series_id}>
                      {s.series_title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="form-grid" style={{ margin: 0 }}>
              <label>
                Series Title
                <input
                  value={seriesTitle}
                  onChange={(e) => setSeriesTitle(e.target.value)}
                  required
                  placeholder="e.g. Midnight Startup Files"
                />
              </label>
              <label>
                Format &amp; Aspect Ratio
                <select value={epFormat} onChange={(e) => setEpFormat(e.target.value)}>
                  <option value="long_form">16:9 Widescreen Episode</option>
                  <option value="shorts">9:16 Vertical Mini-Episode</option>
                </select>
              </label>
              <label>
                Language
                <select value={epLanguage} onChange={(e) => setEpLanguage(e.target.value)}>
                  {['Hinglish', 'English', 'Hindi', 'Spanish'].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label>
                Duration (seconds)
                <input type="number" min={30} max={7200} value={epDuration} onChange={(e) => setEpDuration(e.target.value)} />
              </label>
              <label>
                Lead Character
                <input value={charName} onChange={(e) => setCharName(e.target.value)} />
              </label>
              <label>
                Character Role &amp; Voice
                <div style={{ display: 'flex', gap: 6 }}>
                  <input value={charRole} onChange={(e) => setCharRole(e.target.value)} style={{ flex: 1 }} />
                  <select value={charVoice} onChange={(e) => setCharVoice(e.target.value)} style={{ width: 96 }}>
                    {['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'].map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                </div>
              </label>
            </div>
            <label>
              Episode Plot / Premise
              <textarea
                rows={2}
                value={premise}
                onChange={(e) => setPremise(e.target.value)}
                required
                minLength={4}
                placeholder="e.g. Episode 1 introduces a solo founder discovering a suspicious metric spike at 2 AM."
              />
            </label>
            <button type="submit" className="button primary wide" disabled={busy || !seriesTitle.trim() || premise.trim().length < 4}>
              <Sparkles size={15} /> Generate Next Episode with Continuity
            </button>
          </div>
        </form>
      </div>

      {episodes.length > 0 && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Series Continuity Timeline ({episodes.length} episodes)</h2>
              <p>Saved episode recaps, recurring characters, and planned hooks automatically inform subsequent episodes.</p>
            </div>
          </div>
          <div className="checklist" style={{ marginTop: 12 }}>
            {episodes.map((ep) => (
              <div className="checklist-item" key={ep.id} style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <b>
                    {ep.series_title} · Ep #{ep.episode_number}: {ep.title}
                  </b>
                  <span className="status-text info">{ep.status}</span>
                </div>
                <div className="meta-line">{ep.recap_summary}</div>
                {ep.next_episode_hook && (
                  <div className="meta-line">
                    <b>Next Hook:</b> {ep.next_episode_hook}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function WorkersAndAiRouterPage({ workers, settings, act, busy, setError, showToast }) {
  const [deviceName, setDeviceName] = useState('Windows-RTX3060');
  const [createdTokenInfo, setCreatedTokenInfo] = useState(null);
  const [providersInfo, setProvidersInfo] = useState(null);
  const [usageLedger, setUsageLedger] = useState([]);
  const [routeTask, setRouteTask] = useState('script_rewriting');
  const [routePrompt, setRoutePrompt] = useState('Rewrite a punchy 2-sentence YouTube Shorts hook on automated savings.');
  const [routeResult, setRouteResult] = useState(null);
  const [routeBusy, setRouteBusy] = useState(false);

  async function refreshRouterData() {
    try {
      const [prov, ledg] = await Promise.all([
        api('/models/providers'),
        api('/usage/ledger'),
      ]);
      setProvidersInfo(prov);
      setUsageLedger(Array.isArray(ledg?.entries) ? ledg.entries : []);
    } catch (err) {
      setError?.(err.message);
    }
  }

  useEffect(() => {
    void refreshRouterData();
  }, [settings.llm_provider, settings.ollama_model, settings.routing_mode]);

  async function issueWorkerToken(e) {
    e.preventDefault();
    const res = await act(
      () =>
        api('/workers/token', {
          method: 'POST',
          body: JSON.stringify({ device_name: deviceName.trim() || 'Windows-RTX3060' }),
        }),
      'Worker token issued! Copy it now — it is only displayed once.',
    );
    if (res?.worker_token) {
      setCreatedTokenInfo(res);
    }
  }

  async function runRouteTest(e) {
    e.preventDefault();
    setRouteBusy(true);
    setRouteResult(null);
    try {
      const res = await api('/models/route-test', {
        method: 'POST',
        body: JSON.stringify({ task_kind: routeTask, prompt: routePrompt }),
      });
      setRouteResult(res);
      await refreshRouterData();
    } catch (err) {
      setError?.(err.message);
    } finally {
      setRouteBusy(false);
    }
  }

  const originUrl = typeof window !== 'undefined' ? window.location.origin : 'https://your-cloud-run-url';
  const publicStudioUrl = originUrl.replace('://ais-dev-', '://ais-pre-');

  const kaggleBootstrapCell = createdTokenInfo?.worker_token
    ? `# Run inside a Kaggle Notebook (Accelerator: GPU T4 x2 or P100, Internet: ON)
import os, json, subprocess, time, requests, pathlib

CLOUD_API_URL = "${publicStudioUrl}"
WORKER_TOKEN = "${createdTokenInfo.worker_token}"
WORKER_DEVICE_ID = "${createdTokenInfo.device_id}"

# 0. Verify Studio endpoint is reachable publicly (avoid 404 unpublished or ais-dev login redirect)
probe = requests.get(f"{CLOUD_API_URL}/v1/worker/bundle", headers={"Authorization": f"Bearer {WORKER_TOKEN}"}, timeout=30)
if probe.status_code == 404:
    raise RuntimeError(f"404 from {CLOUD_API_URL}. Click Publish in AI Studio so the public URL is live.")
if "text/html" in probe.headers.get("content-type", "").lower():
    raise RuntimeError(f"Got HTML login redirect from {CLOUD_API_URL}. Do not use ais-dev-*; use the Published public URL.")
if probe.status_code == 401:
    raise RuntimeError("Worker token rejected (401). Generate a fresh token on the Published app URL.")
probe.raise_for_status()
bundle_files = probe.json()["files"]

# 1. Install FFmpeg, DejaVu fonts, Ollama & Python dependencies
!apt-get -qq update && apt-get -qq install -y ffmpeg zstd fonts-dejavu-core > /dev/null
!curl -fsSL https://ollama.com/install.sh | sh
!pip -q install requests psutil pillow edge-tts faster-whisper

# 2. Start Ollama locally inside Kaggle, wait for readiness & pull models
subprocess.Popen(["ollama", "serve"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
for _ in range(25):
    try:
        if requests.get("http://127.0.0.1:11434/api/tags", timeout=2).ok:
            break
    except Exception:
        pass
    time.sleep(1)
!ollama pull qwen3:8b
!ollama pull qwen3:4b

# 3. Write outbound worker bundle & start polling
wdir = pathlib.Path("/kaggle/working/ai_worker")
wdir.mkdir(parents=True, exist_ok=True)
for fname, content in bundle_files.items():
    (wdir / fname).write_text(content, encoding="utf-8")

(wdir / ".env").write_text(f"""CLOUD_API_URL={CLOUD_API_URL}
WORKER_TOKEN={WORKER_TOKEN}
WORKER_DEVICE_ID={WORKER_DEVICE_ID}
WORKER_DEVICE_NAME=${createdTokenInfo.device_name || 'Kaggle-GPU-Worker'}
OLLAMA_URL=http://127.0.0.1:11434
OLLAMA_PRIMARY_MODEL=qwen3:8b
OLLAMA_FALLBACK_MODEL=qwen3:4b
PREFER_NVENC=true
""", encoding="utf-8")

!python /kaggle/working/ai_worker/worker.py`
    : '';

  return (
    <div style={{ display: 'grid', gap: 18 }}>
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>GPU AI Workers — Windows RTX &amp; Kaggle Free GPU (Outbound HTTPS)</h2>
            <p>
              Connect either your Windows 11 PC (RTX 3060) or a free Kaggle GPU Notebook (T4 / P100 · 30 hrs/week) over
              outbound HTTPS — zero tunnels, zero open ports.
            </p>
          </div>
        </div>

        <form onSubmit={issueWorkerToken} style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 14 }}>
          <input
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            placeholder="Device label (e.g. Kaggle-T4-GPU or Windows-RTX3060)"
            style={{ flex: 1, minWidth: 220 }}
          />
          <button type="submit" className="button primary" disabled={busy}>
            <Terminal size={14} /> Generate Worker Device Token
          </button>
        </form>

        {createdTokenInfo?.worker_token && (
          <div style={{ display: 'grid', gap: 12, marginTop: 14 }}>
            {originUrl.includes('ais-dev-') && (
              <div className="callout warn" style={{ fontSize: 13 }}>
                <span>
                  <b>External Workers (Kaggle / Windows):</b> The <code>ais-dev-*</code> preview URL requires a browser login cookie. Click <b>Publish</b> in AI Studio and use your public Cloud Run / <code>ais-pre-*</code> URL as <code>STUDIO_URL</code>.
                </span>
              </div>
            )}

            <div className="callout" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <b>Quick Shell Exports (Bash / Kaggle Terminal — shown once):</b>
                <button
                  type="button"
                  className="button secondary sm"
                  onClick={() => {
                    const publicStudioUrl = originUrl.replace('://ais-dev-', '://ais-pre-');
                    navigator.clipboard?.writeText(`export STUDIO_URL="${publicStudioUrl}"\nexport WORKER_TOKEN="${createdTokenInfo.worker_token}"`);
                    showToast?.('Copied STUDIO_URL & WORKER_TOKEN exports!');
                  }}
                >
                  <Copy size={13} /> Copy Exports
                </button>
              </div>
              <pre className="mono-snippet">{`export STUDIO_URL="${originUrl.replace('://ais-dev-', '://ais-pre-')}"
export WORKER_TOKEN="${createdTokenInfo.worker_token}"`}</pre>
            </div>

            <div className="callout" style={{ flexDirection: 'column', alignItems: 'stretch', background: '#f0fdf4', borderColor: '#86efac', color: '#14532d' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <b>Option A — Kaggle Free GPU Notebook Cell (T4 / P100 — No PC needed):</b>
                <button
                  type="button"
                  className="button primary sm"
                  onClick={() => {
                    navigator.clipboard?.writeText(kaggleBootstrapCell);
                    showToast?.('Copied Kaggle Notebook setup cell!');
                  }}
                >
                  <Copy size={13} /> Copy Kaggle Cell
                </button>
              </div>
              <pre className="mono-snippet" style={{ maxHeight: 210, overflow: 'auto' }}>{kaggleBootstrapCell}</pre>
            </div>

            <div className="callout" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <b>Option B — Windows C:\AIChannelWorker\.env (shown once):</b>
                <button
                  type="button"
                  className="button secondary sm"
                  onClick={() => {
                    const envSnippet = `CLOUD_API_URL=${originUrl.replace('://ais-dev-', '://ais-pre-')}\nWORKER_TOKEN=${createdTokenInfo.worker_token}\nWORKER_DEVICE_ID=${createdTokenInfo.device_id}\nWORKER_DEVICE_NAME=${deviceName.trim() || 'Windows-RTX3060'}\nOLLAMA_URL=http://127.0.0.1:11434\nOLLAMA_PRIMARY_MODEL=qwen3:8b\nOLLAMA_FALLBACK_MODEL=qwen3:4b`;
                    navigator.clipboard?.writeText(envSnippet);
                    showToast?.('Copied C:\\AIChannelWorker\\.env config!');
                  }}
                >
                  <Copy size={13} /> Copy .env Config
                </button>
              </div>
              <pre className="mono-snippet">{`CLOUD_API_URL=${originUrl.replace('://ais-dev-', '://ais-pre-')}
WORKER_TOKEN=${createdTokenInfo.worker_token}
WORKER_DEVICE_ID=${createdTokenInfo.device_id}
WORKER_DEVICE_NAME=${deviceName.trim() || 'Windows-RTX3060'}
OLLAMA_URL=http://127.0.0.1:11434
OLLAMA_PRIMARY_MODEL=qwen3:8b
OLLAMA_FALLBACK_MODEL=qwen3:4b`}</pre>
            </div>
          </div>
        )}

        {workers.length > 0 ? (
          <div className="worker-grid">
            {workers.map((w) => {
              const hw = w.hardware || {};
              const ollamaList = Array.isArray(w.ollama_models) ? w.ollama_models : [];
              return (
                <article className="worker-card" key={w.id}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Server size={16} />
                      <b>{w.device_name}</b>
                    </div>
                    <span className={`status-text ${w.status === 'online' || w.status === 'busy' ? 'ok' : w.status === 'revoked' ? 'err' : 'warn'}`}>
                      {w.status}
                    </span>
                  </div>
                  <div className="meta-line" style={{ margin: 0 }}>
                    GPU: {hw.gpu_name || 'Pending heartbeat'} {hw.vram_used_mb ? `(${hw.vram_used_mb}/${hw.vram_total_mb} MB)` : ''} · RAM:{' '}
                    {hw.ram_percent != null ? `${hw.ram_percent}%` : '—'}
                  </div>
                  <div className="metric-row">
                    <div>
                      <small>Ollama Model</small>
                      <b>{w.active_ollama_model || ollamaList[0] || '—'}</b>
                    </div>
                    <div>
                      <small>Done / Failed</small>
                      <b>
                        {w.completed_jobs_count ?? w.completed_jobs ?? 0} / {w.failed_jobs_count ?? w.failed_jobs ?? 0}
                      </b>
                    </div>
                    <div>
                      <small>Active Job</small>
                      <b>{w.active_job_id ? `#${w.active_job_id} (${w.render_progress ?? w.active_progress ?? 0}%)` : 'Idle'}</b>
                    </div>
                  </div>
                  {ollamaList.length > 0 && (
                    <div className="meta-line" style={{ margin: 0, fontSize: 12 }}>
                      Models ready: {ollamaList.join(', ')}
                    </div>
                  )}
                  <div className="meta-line" style={{ margin: 0, fontSize: 12 }}>
                    Last heartbeat: {w.last_heartbeat_at ? new Date(w.last_heartbeat_at).toLocaleString() : 'Never connected'}
                  </div>
                  {w.last_error && (
                    <div className="meta-line" style={{ margin: 0, fontSize: 12, color: 'var(--err-text)' }}>
                      Last error: {w.last_error}
                    </div>
                  )}
                  <div className="draft-actions">
                    <button
                      type="button"
                      className="delete-link"
                      disabled={busy}
                      onClick={() => act(() => api(`/workers/${w.id}`, { method: 'DELETE' }), 'Worker device revoked')}
                    >
                      <Trash2 size={13} /> Revoke Device
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div style={{ marginTop: 14 }}>
            <Empty
              icon={HardDrive}
              title="No Windows local worker paired yet"
              body="Generate a worker token above and run C:\AIChannelWorker\install-worker.bat on your Windows 11 RTX 3060 PC."
            />
          </div>
        )}
      </section>

      <div className="two-col">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>AI Model Matrix &amp; Intelligent Routing</h2>
              <p>Automatically routes research/planning to Gemini and local rewrites/RAG to Ollama with automatic fallback.</p>
            </div>
            <button type="button" className="button secondary sm" onClick={refreshRouterData}>
              <RefreshCw size={13} /> Refresh
            </button>
          </div>
          {providersInfo && (
            <div className="checklist" style={{ marginTop: 12 }}>
              <div className="checklist-item">
                <span>Cloud AI (Gemini)</span>
                <span className={`status-text ${providersInfo.gemini?.configured ? 'ok' : 'warn'}`}>
                  {providersInfo.gemini?.configured ? providersInfo.gemini.active_model : 'API key missing'}
                </span>
              </div>
              <div className="checklist-item">
                <span>Local Ollama Pool</span>
                <span className="status-text info">
                  {providersInfo.ollama?.initial_models?.join(', ')} ({providersInfo.ollama?.online_workers || 0} worker online)
                </span>
              </div>
              <div className="checklist-item">
                <span>Active Routing Policy</span>
                <select
                  style={{ width: 'auto' }}
                  value={normalizeRoutingMode(settings.routing_mode)}
                  disabled={busy}
                  onChange={(e) =>
                    act(
                      () => api('/settings', { method: 'PATCH', body: JSON.stringify({ routing_mode: e.target.value }) }),
                      'AI routing mode updated',
                    )
                  }
                >
                  {ROUTING_MODE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          <form onSubmit={runRouteTest} className="auth-form" style={{ marginTop: 14 }}>
            <label>
              Test Task Type
              <select value={routeTask} onChange={(e) => setRouteTask(e.target.value)}>
                <option value="research">research → Gemini Cloud</option>
                <option value="content_planning">content_planning → Gemini Cloud</option>
                <option value="complex_scripts">complex_scripts → Gemini Cloud</option>
                <option value="script_rewriting">script_rewriting → Local Ollama (w/ fallback)</option>
                <option value="content_adaptation">content_adaptation → Local Ollama (w/ fallback)</option>
                <option value="rag_retrieval">rag_retrieval → Local Ollama</option>
              </select>
            </label>
            <label>
              Test Prompt
              <input value={routePrompt} onChange={(e) => setRoutePrompt(e.target.value)} />
            </label>
            <button type="submit" className="button secondary" disabled={routeBusy}>
              {routeBusy ? <LoaderCircle size={14} className="spin" /> : <Activity size={14} />}
              Test AI Routing &amp; Latency
            </button>
          </form>

          {routeResult && (
            <div className="draft-detail-box" style={{ marginTop: 12 }}>
              <b style={{ fontSize: 12.5 }}>
                Executed on {routeResult.provider}:{routeResult.model} in {routeResult.latencyMs} ms
              </b>
              <pre className="mono-snippet">{JSON.stringify(routeResult.data, null, 2)}</pre>
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Usage &amp; Quota Ledger ({usageLedger.length})</h2>
              <p>Tracks real model provider calls, response times, video seconds, and failures.</p>
            </div>
          </div>
          {usageLedger.length > 0 ? (
            <div className="checklist" style={{ marginTop: 12 }}>
              {usageLedger.slice(0, 14).map((u) => (
                <div className="checklist-item" key={u.id}>
                  <span>
                    <b>{u.provider}:{u.model}</b> · {u.operation} ({u.latency_ms} ms)
                  </span>
                  <span className={`status-text ${u.status === 'ok' ? 'ok' : 'err'}`}>{u.status}</span>
                </div>
              ))}
            </div>
          ) : (
            <Empty
              icon={Activity}
              title="No model calls recorded yet"
              body="Run a Route Test or generate a script/long-form video to populate usage telemetry."
            />
          )}
        </section>
      </div>
    </div>
  );
}

function RagKnowledgeMemoryPanel({ channels, act, busy, setError, showToast }) {
  const [chunks, setChunks] = useState([]);
  const [channelId, setChannelId] = useState('');
  const [title, setTitle] = useState('');
  const [sourceType, setSourceType] = useState('brand_note');
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState([]);

  async function refreshChunks() {
    const res = await api(`/rag/chunks${channelId ? `?channel_id=${channelId}` : ''}`).catch(() => ({ chunks: [] }));
    setChunks(Array.isArray(res?.chunks) ? res.chunks : []);
  }

  useEffect(() => {
    void refreshChunks();
  }, [channelId]);

  async function ingest(e) {
    e.preventDefault();
    const res = await act(
      () =>
        api('/rag/ingest', {
          method: 'POST',
          body: JSON.stringify({
            channel_id: channelId ? Number(channelId) : null,
            title,
            source_type: sourceType,
            text,
          }),
        }),
      'Knowledge indexed into RAG memory!',
    );
    if (res) {
      setTitle('');
      setText('');
      await refreshChunks();
    }
  }

  async function search(e) {
    e.preventDefault();
    try {
      const res = await api('/rag/query', {
        method: 'POST',
        body: JSON.stringify({
          channel_id: channelId ? Number(channelId) : null,
          query,
          limit: 5,
        }),
      });
      setMatches(res?.matches || []);
      showToast?.(`Found ${res?.matches?.length || 0} matching knowledge chunks`);
    } catch (err) {
      setError?.(err.message);
    }
  }

  return (
    <div className="two-col">
      <form className="panel" onSubmit={ingest}>
        <div className="panel-header">
          <div>
            <h2>Ingest Channel Knowledge (RAG)</h2>
            <p>Store channel style guides, analytics takeaways, past winning hooks, and domain notes for script retrieval.</p>
          </div>
        </div>
        <div className="auth-form" style={{ marginTop: 12 }}>
          <div className="form-grid" style={{ margin: 0 }}>
            <label>
              Channel Scope
              <select value={channelId} onChange={(e) => setChannelId(e.target.value)}>
                <option value="">All Workspace Channels</option>
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Memory Category
              <select value={sourceType} onChange={(e) => setSourceType(e.target.value)}>
                <option value="brand_note">Brand &amp; Style Guide</option>
                <option value="analytics_feedback">Analytics Learning</option>
                <option value="topic_fact">Fact / Research Brief</option>
                <option value="series_lore">Series Lore &amp; Continuity</option>
              </select>
            </label>
          </div>
          <label>
            Knowledge Title
            <input value={title} onChange={(e) => setTitle(e.target.value)} required placeholder="e.g. Winning Finance Hooks Q4" />
          </label>
          <label>
            Content / Notes
            <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} required minLength={10} placeholder="Paste channel learnings, banned phrases, or factual references…" />
          </label>
          <button type="submit" className="button primary wide" disabled={busy}>
            <BookOpen size={14} /> Chunk &amp; Index Knowledge
          </button>
        </div>
      </form>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Semantic Search &amp; Indexed Chunks ({chunks.length})</h2>
            <p>Queries Ollama nomic-embed-text or lexical embeddings inside your isolated tenant scope.</p>
          </div>
        </div>
        <form onSubmit={search} style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search stored channel memory…" />
          <button type="submit" className="button secondary sm">Search</button>
        </form>
        {matches.length > 0 && (
          <div className="checklist" style={{ marginTop: 12 }}>
            {matches.map((m) => (
              <div className="checklist-item" key={m.id} style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <b>{m.title}</b>
                  <span className="status-text ok">Score: {Number(m.score || 0).toFixed(3)}</span>
                </div>
                <div className="meta-line">{m.chunk_text}</div>
              </div>
            ))}
          </div>
        )}
        <div className="checklist" style={{ marginTop: 12 }}>
          {chunks.slice(0, 10).map((ck) => (
            <div className="checklist-item" key={ck.id}>
              <span>
                <b>{ck.title}</b> · {ck.source_type} ({ck.embedding_model})
              </span>
              <button
                type="button"
                className="delete-link"
                onClick={() =>
                  act(async () => {
                    await api(`/rag/chunks/${ck.id}`, { method: 'DELETE' });
                    await refreshChunks();
                  }, 'Chunk removed')
                }
              >
                Delete
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function QloraDatasetPanel({ channels, trainingProfiles, act, busy, setError, showToast }) {
  const [examples, setExamples] = useState([]);
  const [exportStats, setExportStats] = useState(null);
  const [userPrompt, setUserPrompt] = useState('');
  const [idealOutput, setIdealOutput] = useState('');
  const [channelId, setChannelId] = useState('');
  const [profileId, setProfileId] = useState('');
  const [qualityScore, setQualityScore] = useState(90);

  async function refreshDataset() {
    try {
      const [ex, ds] = await Promise.all([
        api('/training/examples'),
        api('/training/dataset/export'),
      ]);
      setExamples(Array.isArray(ex?.examples) ? ex.examples : []);
      setExportStats(ds || null);
    } catch (err) {
      setError?.(err.message);
    }
  }

  useEffect(() => {
    void refreshDataset();
  }, []);

  async function addExample(e) {
    e.preventDefault();
    const res = await act(async () => {
      const out = await api('/training/examples', {
        method: 'POST',
        body: JSON.stringify({
          channel_id: channelId ? Number(channelId) : null,
          training_profile_id: profileId ? Number(profileId) : null,
          user_prompt: userPrompt,
          ideal_output: idealOutput,
          quality_score: Number(qualityScore) || 90,
        }),
      });
      setUserPrompt('');
      setIdealOutput('');
      return out;
    }, 'Training example added!');
    if (res) await refreshDataset();
  }

  async function downloadJsonl() {
    try {
      const token = await getFreshIdToken(false);
      const resp = await fetch('/api/training/dataset/export?download=1', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!resp.ok) throw new Error('Could not export JSONL dataset');
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'channel-training-dataset.jsonl';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast?.('Downloaded channel-training-dataset.jsonl');
    } catch (err) {
      setError?.(err.message);
    }
  }

  return (
    <div className="two-col">
      <form className="panel" onSubmit={addExample}>
        <div className="panel-header">
          <div>
            <h2>Curate High-Performing Training Examples</h2>
            <p>Add approved prompt → script pairs for export into local QLoRA fine-tuning (qwen3:8b / qwen3:4b).</p>
          </div>
        </div>
        <div className="auth-form" style={{ marginTop: 12 }}>
          <div className="form-grid" style={{ margin: 0 }}>
            <label>
              Channel (optional)
              <select value={channelId} onChange={(e) => setChannelId(e.target.value)}>
                <option value="">All Channels</option>
                {channels.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </label>
            <label>
              Training Profile (optional)
              <select value={profileId} onChange={(e) => setProfileId(e.target.value)}>
                <option value="">Any Profile</option>
                {trainingProfiles.map((tp) => (
                  <option key={tp.id} value={tp.id}>{tp.name}</option>
                ))}
              </select>
            </label>
          </div>
          <label>
            Prompt / Video Brief
            <input value={userPrompt} onChange={(e) => setUserPrompt(e.target.value)} required placeholder="Write a Hinglish AI productivity short..." />
          </label>
          <label>
            Ideal Approved Script Output
            <textarea rows={4} value={idealOutput} onChange={(e) => setIdealOutput(e.target.value)} required minLength={15} placeholder="Ideal hook, explanation, and CTA..." />
          </label>
          <label>
            Quality Score (1–100)
            <input type="number" min={1} max={100} value={qualityScore} onChange={(e) => setQualityScore(e.target.value)} />
          </label>
          <button type="submit" className="button primary wide" disabled={busy}>
            <Plus size={14} /> Add Approved Example
          </button>
        </div>
      </form>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Export QLoRA Dataset ({exportStats?.recordsCount ?? exportStats?.count ?? 0} deduplicated rows)</h2>
            <p>Ready for RTX 3060 12 GB training via training/qlora_train.py + Ollama Modelfile registration.</p>
          </div>
          <button type="button" className="button primary sm" onClick={downloadJsonl}>
            <Download size={13} /> Download .jsonl
          </button>
        </div>
        <div className="draft-detail-box" style={{ marginTop: 12 }}>
          <b style={{ fontSize: 12.5 }}>Run on your Windows RTX 3060 PC:</b>
          <pre className="mono-snippet">{`python training/qlora_train.py --dataset channel-training-dataset.jsonl --base-model unsloth/Qwen2.5-7B-Instruct-bnb-4bit --output-dir ./lora_out`}</pre>
        </div>
        <div className="checklist" style={{ marginTop: 12 }}>
          {examples.slice(0, 8).map((ex) => (
            <div className="checklist-item" key={ex.id}>
              <span>{ex.user_prompt?.slice(0, 80)}</span>
              <span className="status-text ok">Score {ex.quality_score}</span>
            </div>
          ))}
          {examples.length === 0 && <div className="meta-line">No manual examples yet — export also merges approved high-scoring video drafts automatically.</div>}
        </div>
      </section>
    </div>
  );
}

function TeamRbacAndAuditPanel({ act, busy, setError, showToast }) {
  const [tenantData, setTenantData] = useState(null);
  const [members, setMembers] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('Channel Manager');
  const [dailyLimit, setDailyLimit] = useState(10);

  async function refreshTeam() {
    try {
      const [ten, mem, aud] = await Promise.all([
        api('/tenant'),
        api('/tenant/members'),
        api('/audit-logs'),
      ]);
      setTenantData(ten);
      setMembers(Array.isArray(mem?.members) ? mem.members : []);
      setAuditLogs(Array.isArray(aud) ? aud : []);
      if (ten?.tenant?.daily_publish_limit) setDailyLimit(ten.tenant.daily_publish_limit);
    } catch (err) {
      setError?.(err.message);
    }
  }

  useEffect(() => {
    void refreshTeam();
  }, []);

  async function inviteMember(e) {
    e.preventDefault();
    const res = await act(
      () =>
        api('/tenant/members', {
          method: 'POST',
          body: JSON.stringify({ email: inviteEmail.trim(), role: inviteRole }),
        }),
      'Team member permissions updated',
    );
    if (res) {
      setInviteEmail('');
      await refreshTeam();
    }
  }

  return (
    <div className="two-col">
      <div style={{ display: 'grid', gap: 16 }}>
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Tenant &amp; Role-Based Access ({tenantData?.context?.role || 'Viewer'})</h2>
              <p>Strict tenant isolation across 7 roles: Super Admin, Tenant Admin, Channel Manager, Editor, Creator, Viewer, Worker.</p>
            </div>
          </div>
          {tenantData?.tenant && (
            <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap', marginTop: 12 }}>
              <label style={{ flex: 1, minWidth: 160 }}>
                Daily Tenant Publish Cap
                <input type="number" min={1} max={50} value={dailyLimit} onChange={(e) => setDailyLimit(e.target.value)} />
              </label>
              <button
                type="button"
                className="button secondary sm"
                disabled={busy}
                onClick={() =>
                  act(
                    () => api('/tenant', { method: 'PATCH', body: JSON.stringify({ daily_publish_limit: Number(dailyLimit) }) }),
                    'Tenant daily publish cap updated',
                  )
                }
              >
                Save Cap
              </button>
            </div>
          )}

          <form onSubmit={inviteMember} className="auth-form" style={{ marginTop: 14 }}>
            <div className="form-grid" style={{ margin: 0 }}>
              <label>
                Member Email
                <input type="email" value={inviteEmail} onChange={(e) => setInviteEmail(e.target.value)} required placeholder="editor@studio.com" />
              </label>
              <label>
                RBAC Role
                <select value={inviteRole} onChange={(e) => setInviteRole(e.target.value)}>
                  {(tenantData?.available_roles || ['Super Admin', 'Tenant Admin', 'Channel Manager', 'Editor', 'Creator', 'Viewer', 'Worker']).map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
              </label>
            </div>
            <button type="submit" className="button primary sm" disabled={busy}>
              <Users size={13} /> Grant / Update Role
            </button>
          </form>

          <div className="checklist" style={{ marginTop: 14 }}>
            {members.map((m) => (
              <div className="checklist-item" key={m.uid}>
                <span>
                  <b>{m.email}</b> · {m.role}
                </span>
                <button
                  type="button"
                  className="delete-link"
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      await api(`/tenant/members/${encodeURIComponent(m.uid)}`, { method: 'DELETE' });
                      await refreshTeam();
                    }, 'Member removed')
                  }
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        </section>
      </div>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Security &amp; Action Audit Logs ({auditLogs.length})</h2>
            <p>Immutable tenant log tracking role changes, worker pairing, safety stops, and publishes.</p>
          </div>
          <button type="button" className="button secondary sm" onClick={() => { void refreshTeam(); showToast?.('Audit logs refreshed'); }}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
        <div className="checklist" style={{ marginTop: 12 }}>
          {auditLogs.slice(0, 15).map((log) => (
            <div className="checklist-item" key={log.id} style={{ flexDirection: 'column', alignItems: 'stretch', gap: 2 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <b>{log.action}</b>
                <span className="status-text info">{log.actor_role}</span>
              </div>
              <div className="meta-line" style={{ margin: 0, fontSize: 12 }}>
                {log.resource_type}:{log.resource_id} · {log.created_at ? new Date(log.created_at).toLocaleString() : ''}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function Empty({ icon: Icon, title, body, action, actionLabel = 'Open' }) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon size={20} />
      </div>
      <b>{title}</b>
      <p>{body}</p>
      {action && (
        <button type="button" className="button primary sm" onClick={action}>
          {actionLabel} <ArrowUpRight size={14} />
        </button>
      )}
    </div>
  );
}
