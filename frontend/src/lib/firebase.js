import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  updateProfile,
  deleteUser,
  signOut,
  onAuthStateChanged,
} from 'firebase/auth';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  getDocFromServer,
  query,
  where,
  setDoc,
  updateDoc,
  deleteDoc,
  serverTimestamp,
} from 'firebase/firestore';
import {
  getStorage,
  ref as storageRef,
  uploadBytes,
  uploadBytesResumable,
  getDownloadURL,
  deleteObject,
} from 'firebase/storage';
import firebaseConfig from '../../../firebase-applet-config.json';
import { normalizeRoutingMode } from './routingMode.js';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const storage = getStorage(app);
export const defaultStorageBucket = firebaseConfig.storageBucket || '';
export const googleProvider = new GoogleAuthProvider();

export const OperationType = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
};

export function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid || null,
      email: auth.currentUser?.email || null,
      emailVerified: auth.currentUser?.emailVerified ?? null,
      isAnonymous: auth.currentUser?.isAnonymous ?? null,
      tenantId: auth.currentUser?.tenantId || null,
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
testConnection();

export function mapFirebaseAuthError(error) {
  const code = error?.code || '';
  switch (code) {
    case 'auth/email-already-in-use':
      return 'An account with this email already exists. Try signing in or resetting your password.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Invalid email or password. Double-check your credentials and try again.';
    case 'auth/weak-password':
      return 'Password is too weak. Choose at least 8 characters with uppercase, lowercase, and numbers.';
    case 'auth/invalid-email':
      return 'Enter a valid email address.';
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'Google sign-in popup was closed before finishing.';
    case 'auth/popup-blocked':
      return 'Sign-in popup was blocked by your browser. Allow popups for this site and retry.';
    case 'auth/network-request-failed':
      return 'Network error while contacting Firebase Authentication. Check your connection and retry.';
    case 'auth/user-disabled':
      return 'This Firebase account has been disabled by an administrator.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a moment before trying again.';
    case 'auth/requires-recent-login':
      return 'For security, please sign out and sign back in recently before deleting your account.';
    case 'auth/operation-not-allowed':
      return 'This sign-in provider is not enabled yet in Firebase Console > Authentication > Sign-in method.';
    default:
      return error?.message || 'Authentication request failed.';
  }
}

export function subscribeAuth(callback) {
  return onAuthStateChanged(auth, callback);
}

export async function signUpWithEmail(displayName, email, password) {
  const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
  if (displayName.trim()) {
    await updateProfile(cred.user, { displayName: displayName.trim().slice(0, 120) });
  }
  await sendEmailVerification(cred.user);
  return cred.user;
}

export async function signInWithEmail(email, password) {
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  return cred.user;
}

export async function signInWithGoogle() {
  const cred = await signInWithPopup(auth, googleProvider);
  if (cred.user?.emailVerified) {
    await syncUserProfile(cred.user).catch(() => {});
  }
  return cred.user;
}

export async function resendVerificationEmail() {
  if (!auth.currentUser) throw new Error('No signed-in user.');
  await sendEmailVerification(auth.currentUser);
}

export async function reloadFirebaseUser() {
  if (!auth.currentUser) return null;
  await auth.currentUser.reload();
  return auth.currentUser;
}

export async function sendPasswordReset(email) {
  await sendPasswordResetEmail(auth, email.trim());
}

export async function signOutFirebase() {
  await signOut(auth);
}

export async function deleteCurrentFirebaseAccount() {
  if (!auth.currentUser) throw new Error('No signed-in user.');
  await deleteUser(auth.currentUser);
}

export async function syncUserProfile(user) {
  if (!user || !user.emailVerified) return null;
  const userPath = `users/${user.uid}`;
  try {
    const userRef = doc(db, 'users', user.uid);
    const snap = await getDoc(userRef);
    const displayName = (user.displayName || user.email || 'Studio Creator').slice(0, 120);
    const email = (user.email || '').slice(0, 254);

    if (!snap.exists()) {
      await setDoc(userRef, {
        uid: user.uid,
        email,
        displayName,
        role: 'user',
        active: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return { uid: user.uid, email, displayName, role: 'user', active: true };
    }
    await updateDoc(userRef, {
      displayName,
      updatedAt: serverTimestamp(),
    });
    return { ...snap.data(), displayName };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
    return null;
  }
}

function toIsoString(val) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (typeof val?.toDate === 'function') return val.toDate().toISOString();
  return '';
}

function clampStr(v, maxLen, fallback = '') {
  const s = v === undefined || v === null ? fallback : String(v);
  return s.slice(0, maxLen);
}

function clampNonEmpty(v, maxLen, fallback) {
  const s = clampStr(v, maxLen).trim();
  return s.length > 0 ? s : fallback;
}

function clampInt(v, min, max, fallback) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function isValidFirestoreId(id) {
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(id);
}

const VALID_SUBTITLE_STYLES = ['Bold', 'Minimal', 'High Contrast', 'None'];
const VALID_DRAFT_STATUSES = ['queued', 'draft', 'rendering', 'ready', 'published', 'failed', 'canceled'];
const VALID_APPROVAL_STATUSES = ['pending_review', 'approved', 'rejected'];
const VALID_REVIEW_STATUSES = ['pending', 'approved', 'rejected'];

export async function fetchWorkspaceFromFirestore(uid) {
  if (!uid || !auth.currentUser?.emailVerified) {
    return { settings: null, channels: [], trends: [], drafts: [], published: [], knownDocs: new Map() };
  }

  const knownDocs = new Map();
  let settings = null;

  const settingsPath = `userSettings/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'userSettings', uid));
    if (snap.exists()) {
      const d = snap.data();
      settings = {
        ...d,
        createdAt: toIsoString(d.createdAt),
        updatedAt: toIsoString(d.updatedAt),
      };
      knownDocs.set(settingsPath, { exists: true, status: 'active' });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, settingsPath);
  }

  const listOwnedCollection = async (colName) => {
    try {
      const q = query(collection(db, colName), where('ownerId', '==', uid));
      const snap = await getDocs(q);
      return snap.docs.map((docSnap) => {
        const d = docSnap.data();
        const docPath = `${colName}/${docSnap.id}`;
        knownDocs.set(docPath, { exists: true, status: d.status || '' });
        return {
          id: docSnap.id,
          ...d,
          createdAt: toIsoString(d.createdAt),
          updatedAt: toIsoString(d.updatedAt),
        };
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, colName);
      return [];
    }
  };

  const [channels, trends, drafts, published] = await Promise.all([
    listOwnedCollection('channels'),
    listOwnedCollection('trends'),
    listOwnedCollection('contentDrafts'),
    listOwnedCollection('publishedPosts'),
  ]);

  return { settings, channels, trends, drafts, published, knownDocs };
}

async function upsertDocGuarded(colName, docId, mutablePayload, createOnlyPayload, hash, syncState) {
  const docPath = `${colName}/${docId}`;
  if (syncState.hashes.get(docPath) === hash) return;

  const docRef = doc(db, colName, docId);
  const meta = syncState.knownDocs.get(docPath);

  try {
    let existsOnServer = meta?.exists;
    let docStatus = meta?.status || '';

    if (meta === undefined) {
      try {
        const existingSnap = await getDoc(docRef);
        if (existingSnap.exists()) {
          existsOnServer = true;
          docStatus = existingSnap.data()?.status || 'active';
          syncState.knownDocs.set(docPath, { exists: true, status: docStatus });
        }
      } catch {
        // Non-existent docs may trigger permission-denied on rules inspecting resource.data.ownerId; fall through to setDoc create.
      }
    }

    if (existsOnServer) {
      if (colName === 'publishedPosts' || (colName === 'contentDrafts' && docStatus === 'published')) {
        syncState.hashes.set(docPath, hash);
        return;
      }
      try {
        await updateDoc(docRef, {
          ...mutablePayload,
          updatedAt: serverTimestamp(),
        });
        syncState.knownDocs.set(docPath, { exists: true, status: mutablePayload.status || docStatus || '' });
        syncState.hashes.set(docPath, hash);
        return;
      } catch (err) {
        if (err?.code !== 'not-found') throw err;
      }
    }

    await setDoc(docRef, {
      ...createOnlyPayload,
      ...mutablePayload,
      createdAt: serverTimestamp(),
      ...(colName === 'publishedPosts' ? {} : { updatedAt: serverTimestamp() }),
    });
    syncState.knownDocs.set(docPath, { exists: true, status: mutablePayload.status || '' });
    syncState.hashes.set(docPath, hash);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}

export async function syncWorkspaceToFirestore(uid, exported, syncState) {
  if (!uid || !auth.currentUser?.emailVerified || !exported) return;

  // 1. UserSettings
  if (exported.settings && isValidFirestoreId(uid)) {
    const s = exported.settings;
    const mutableSettings = {
      simulationMode: Boolean(s.simulation_mode),
      automationEnabled: Boolean(s.automation_enabled),
      freeTierOnly: Boolean(s.free_tier_only),
      llmProvider: s.llm_provider === 'ollama' ? 'ollama' : 'gemini',
      geminiModel: clampStr(s.gemini_model, 120),
      ollamaUrl: clampStr(s.ollama_url, 300),
      ollamaModel: clampStr(s.ollama_model, 120),
      routingMode: normalizeRoutingMode(s.routing_mode, 'intelligent'),
      ollamaTimeoutMs: clampInt(s.ollama_timeout_ms, 5000, 300000, 45000),
      cloudFallbackEnabled: s.cloud_fallback_enabled === undefined ? true : Boolean(s.cloud_fallback_enabled),
      localFallbackEnabled: s.local_fallback_enabled === undefined ? true : Boolean(s.local_fallback_enabled),
      ttsProvider: ['none', 'gemini', 'elevenlabs'].includes(s.tts_provider) ? s.tts_provider : 'none',
      ttsVoice: ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'].includes(s.tts_voice) ? s.tts_voice : 'Kore',
      ttsEffect: clampStr(s.tts_effect, 40, 'studio'),
      presenterMode: ['auto', 'character_only', 'photo_first'].includes(s.presenter_mode) ? s.presenter_mode : 'auto',
      reportEmail: clampStr(s.report_email, 254),
      dailyReportEnabled: s.daily_report_enabled === undefined ? true : Boolean(s.daily_report_enabled),
      emergencyStop: Boolean(s.emergency_stop),
      metaFbAppId: clampStr(s.meta_fb_app_id, 30),
      metaFbConfigId: clampStr(s.meta_fb_config_id, 30),
      timezone: clampNonEmpty(s.timezone, 80, 'Asia/Kolkata'),
    };
    const settingsHash = JSON.stringify(mutableSettings);
    await upsertDocGuarded('userSettings', uid, mutableSettings, { ownerId: uid }, settingsHash, syncState);
  }

  // 2. Channels MUST sync before Trends / ContentDrafts / PublishedPosts (security rules verify parent channel ownership)
  const syncedChannelIds = new Set();
  for (const c of exported.channels || []) {
    if (!isValidFirestoreId(c.cloud_id)) continue;
    const mutableChannel = {
      name: clampNonEmpty(c.name, 160, 'Channel'),
      nicheName: clampNonEmpty(c.niche_name, 100, 'Other'),
      language: clampNonEmpty(c.language, 40, 'English'),
      audience: clampStr(c.audience, 200),
      style: clampStr(c.style || c.content_kind, 80, 'Educational Explainer'),
      contentKind: clampStr(c.content_kind, 80, 'Educational Explainer'),
      contentFormat: ['short', 'long_video', 'storyteller'].includes(c.content_format) ? c.content_format : 'short',
      defaultPrivacyStatus: ['public', 'unlisted', 'private'].includes(c.default_privacy_status) ? c.default_privacy_status : 'private',
      executionPreference: ['auto', 'cloud', 'local_worker'].includes(c.execution_preference) ? c.execution_preference : 'cloud',
      contentBrief: clampStr(c.content_brief, 300),
      preferredFeedUrl: clampStr(c.preferred_feed_url, 300),
      tone: clampStr(c.tone, 80, 'Clear and informative'),
      durationSeconds: clampInt(c.duration_seconds, 10, 7200, 35),
      voice: clampStr(c.voice, 80),
      subtitleStyle: VALID_SUBTITLE_STYLES.includes(c.subtitle_style) ? c.subtitle_style : 'Bold',
      postsPerDay: clampInt(c.posts_per_day, 1, 20, 1),
      preferredTimesJson: clampStr(c.preferred_times_json, 500, '["12:30"]'),
      publishWindowStart: clampStr(c.publish_window_start, 5, '08:00'),
      publishWindowEnd: clampStr(c.publish_window_end, 5, '22:00'),
      timezone: clampNonEmpty(c.timezone, 80, 'Asia/Kolkata'),
      scheduleTimerTime: clampStr(c.schedule_timer_time, 5),
      automationMode: c.automation_mode === 'auto' ? 'auto' : 'manual',
      approvalRequired: c.approval_required === undefined ? true : Boolean(c.approval_required),
      agentEnabled: Boolean(c.agent_enabled),
      agentGoal: clampStr(c.agent_goal, 400),
      agentAutoApprove: Boolean(c.agent_auto_approve),
      seriesMemoryJson: clampStr(c.series_memory_json, 20000, '{}'),
      active: Boolean(c.active),
    };
    const createOnlyChannel = {
      ownerId: uid,
      platform: c.platform === 'instagram' ? 'instagram' : 'youtube',
    };
    const hash = JSON.stringify({ ...createOnlyChannel, ...mutableChannel });
    await upsertDocGuarded('channels', c.cloud_id, mutableChannel, createOnlyChannel, hash, syncState);
    syncedChannelIds.add(c.cloud_id);
  }

  // 3. Research Trends
  for (const t of exported.trends || []) {
    if (!isValidFirestoreId(t.cloud_id)) continue;
    const chId = isValidFirestoreId(t.channel_cloud_id) && syncedChannelIds.has(t.channel_cloud_id) ? t.channel_cloud_id : '';
    const mutableTrend = {
      topic: clampNonEmpty(t.topic, 300, 'Topic'),
      verified: Boolean(t.verified),
      reviewStatus: VALID_REVIEW_STATUSES.includes(t.review_status) ? t.review_status : 'pending',
      reviewedAt: clampStr(t.reviewed_at, 64),
      summary: clampStr(t.summary, 4000),
    };
    const createOnlyTrend = {
      ownerId: uid,
      channelId: chId,
      nicheName: clampNonEmpty(t.niche_name, 100, 'Other'),
      sourceTitle: clampNonEmpty(t.source_title, 300, 'Source'),
      sourceUrl: clampNonEmpty(t.source_url, 500, 'https://example.com'),
      publisher: clampStr(t.publisher, 160),
      publishedAt: clampStr(t.published_at, 64),
    };
    const hash = JSON.stringify({ ...createOnlyTrend, ...mutableTrend });
    await upsertDocGuarded('trends', t.cloud_id, mutableTrend, createOnlyTrend, hash, syncState);
  }

  // 4. Content Drafts (Full long-form script & duration preservation — safe inside Firestore 1 MiB doc cap)
  const syncedDraftIds = new Set();
  for (const d of exported.drafts || []) {
    if (!isValidFirestoreId(d.cloud_id) || !isValidFirestoreId(d.channel_cloud_id)) continue;
    if (!syncedChannelIds.has(d.channel_cloud_id)) continue;
    const tags = Array.isArray(d.hashtags)
      ? d.hashtags
          .map((x) => clampStr(x, 60).trim())
          .filter(Boolean)
          .slice(0, 40)
      : [];
    const mutableDraft = {
      title: clampNonEmpty(d.title, 300, 'Untitled Draft'),
      hook: clampStr(d.hook, 1000),
      topic: clampNonEmpty(d.topic, 300, 'General'),
      language: clampNonEmpty(d.language, 40, 'English'),
      contentFormat: ['short', 'long_video', 'storyteller'].includes(d.content_format) ? d.content_format : 'short',
      aspectRatio: ['9:16', '16:9', '1:1'].includes(d.aspect_ratio) ? d.aspect_ratio : '9:16',
      durationSeconds: clampInt(d.duration_seconds, 5, 7200, 35),
      tone: clampStr(d.tone, 80, 'Educational'),
      script: clampStr(d.script, 100000),
      description: clampStr(d.description, 20000),
      hashtags: tags,
      scenesJson: clampStr(d.scenes_json, 60000, '[]'),
      chaptersJson: clampStr(d.chapters_json, 20000, '[]'),
      seriesId: clampStr(d.series_id, 128),
      episodeNumber: clampInt(d.episode_number, 0, 10000, 0),
      qualityChecked: Boolean(d.quality_checked),
      privacyStatus: ['public', 'unlisted', 'private'].includes(d.privacy_status) ? d.privacy_status : 'private',
      presenterMode: ['auto', 'character_only', 'photo_first'].includes(d.presenter_mode) ? d.presenter_mode : 'auto',
      subtitleStyle: VALID_SUBTITLE_STYLES.includes(d.subtitle_style) ? d.subtitle_style : 'Bold',
      captionText: clampStr(d.caption_text, 20000),
      approvalStatus: VALID_APPROVAL_STATUSES.includes(d.approval_status) ? d.approval_status : 'pending_review',
      approvedAt: clampStr(d.approved_at, 64),
      status: VALID_DRAFT_STATUSES.includes(d.status) ? d.status : 'draft',
      stagedVideoUrl: clampStr(d.staged_video_url, 1500),
      stagedStoragePath: clampStr(d.staged_storage_path, 500),
      batchId: clampStr(d.batch_id, 128),
      waveIndex: clampInt(d.wave_index, 0, 1000, 0),
      autoRender: Boolean(d.auto_render),
      includeNarration: Boolean(d.include_narration),
      autoPublish: Boolean(d.auto_publish),
      generateAt: clampStr(d.generate_at, 64),
      scheduledPublishAt: clampStr(d.scheduled_publish_at, 64),
      providerName: clampStr(d.provider_name, 40),
      modelId: clampStr(d.model_id, 120),
    };
    const createOnlyDraft = {
      ownerId: uid,
      channelId: d.channel_cloud_id,
    };
    const hash = JSON.stringify({ ...createOnlyDraft, ...mutableDraft });
    await upsertDocGuarded('contentDrafts', d.cloud_id, mutableDraft, createOnlyDraft, hash, syncState);
    syncedDraftIds.add(d.cloud_id);
  }

  // 5. Published Posts
  for (const p of exported.published || []) {
    if (!isValidFirestoreId(p.cloud_id) || !isValidFirestoreId(p.channel_cloud_id) || !isValidFirestoreId(p.content_cloud_id)) continue;
    if (!syncedChannelIds.has(p.channel_cloud_id) || !syncedDraftIds.has(p.content_cloud_id)) continue;
    const createPost = {
      ownerId: uid,
      channelId: p.channel_cloud_id,
      contentId: p.content_cloud_id,
      platform: p.platform === 'instagram' ? 'instagram' : 'youtube',
      platformPostId: clampNonEmpty(p.platform_post_id, 200, 'post'),
      platformUrl: clampStr(p.platform_url, 500),
      privacyStatus: clampStr(p.privacy_status, 40, 'private'),
      scheduledPublishAt: clampStr(p.scheduled_publish_at, 64),
      publishedAt: clampNonEmpty(p.published_at, 64, new Date().toISOString()),
    };
    const hash = JSON.stringify(createPost);
    await upsertDocGuarded('publishedPosts', p.cloud_id, {}, createPost, hash, syncState);
  }
}

export async function deleteChannelFromFirestore(channelCloudId, cascadeCloudIds, syncState) {
  if (!auth.currentUser?.emailVerified || !isValidFirestoreId(channelCloudId)) return;
  const delDoc = async (colName, id) => {
    if (!isValidFirestoreId(id)) return;
    const docPath = `${colName}/${id}`;
    try {
      await deleteDoc(doc(db, colName, id));
      syncState?.knownDocs?.delete(docPath);
      syncState?.hashes?.delete(docPath);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, docPath);
    }
  };

  for (const id of cascadeCloudIds?.published || []) await delDoc('publishedPosts', id);
  for (const id of cascadeCloudIds?.drafts || []) await delDoc('contentDrafts', id);
  for (const id of cascadeCloudIds?.trends || []) await delDoc('trends', id);
  await delDoc('channels', channelCloudId);
}

export async function purgeUserCreationsFromFirestore(uid, options = {}) {
  if (!uid || !auth.currentUser?.emailVerified) return 0;
  const keepChannels = Boolean(options?.keepChannels);
  const cols = keepChannels
    ? ['publishedPosts', 'contentDrafts', 'trends']
    : ['publishedPosts', 'contentDrafts', 'trends', 'channels'];
  let deletedCount = 0;
  for (const colName of cols) {
    try {
      const snap = await getDocs(query(collection(db, colName), where('ownerId', '==', uid)));
      for (const docSnap of snap.docs) {
        const docPath = `${colName}/${docSnap.id}`;
        try {
          await deleteDoc(docSnap.ref);
          deletedCount += 1;
        } catch (err) {
          handleFirestoreError(err, OperationType.DELETE, docPath);
        }
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, colName);
    }
  }
  return deletedCount;
}

export async function purgeUserWorkspaceFromFirestore(uid) {
  if (!uid || !auth.currentUser?.emailVerified) return;
  await purgeUserCreationsFromFirestore(uid);
  for (const singleton of ['userSettings', 'users']) {
    const docPath = `${singleton}/${uid}`;
    try {
      await deleteDoc(doc(db, singleton, uid));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, docPath);
    }
  }
}

export const PROJECT_STORAGE_RULES = Object.freeze({
  source: {
    maxBytes: 250 * 1024 * 1024,
    allowPrefixes: ['video/', 'audio/', 'image/'],
    allowExact: ['text/plain'],
  },
  audio: {
    maxBytes: 100 * 1024 * 1024,
    allowPrefixes: ['audio/'],
    allowExact: [],
  },
  subtitles: {
    maxBytes: 2 * 1024 * 1024,
    allowPrefixes: [],
    allowExact: ['application/x-subrip', 'text/vtt', 'text/plain'],
  },
  thumbnails: {
    maxBytes: 15 * 1024 * 1024,
    allowPrefixes: ['image/'],
    allowExact: [],
  },
  exports: {
    maxBytes: 500 * 1024 * 1024,
    allowPrefixes: ['video/'],
    allowExact: [],
  },
});

function sanitizeStorageSegment(raw, fallback = 'item') {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return cleaned || fallback;
}

function makeUniqueSuffix() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().slice(0, 12);
  }
  return Math.random().toString(36).slice(2, 14);
}

export function validateProjectUpload({ folder, contentType, sizeBytes }) {
  const rule = PROJECT_STORAGE_RULES[folder];
  if (!rule) {
    throw new Error(`Unsupported project storage folder: ${String(folder)}`);
  }
  const normalizedType = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
  const allowedMime =
    rule.allowPrefixes.some((p) => normalizedType.startsWith(p)) ||
    rule.allowExact.includes(normalizedType);
  if (!allowedMime) {
    throw new Error(`File type "${normalizedType || 'unknown'}" is not allowed for folder "${folder}".`);
  }
  const size = Number(sizeBytes || 0);
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error('Cannot upload an empty file.');
  }
  if (size > rule.maxBytes) {
    throw new Error(
      `File exceeds maximum allowed size for "${folder}" (${Math.round(rule.maxBytes / (1024 * 1024))} MB).`,
    );
  }
  return { normalizedType, size };
}

export function buildProjectStoragePath(uid, projectId, folder, fileName) {
  if (!PROJECT_STORAGE_RULES[folder]) {
    throw new Error(`Unsupported project storage folder: ${String(folder)}`);
  }
  const safeUid = sanitizeStorageSegment(uid, 'user');
  const safeProject = sanitizeStorageSegment(projectId, 'project');
  const safeName = sanitizeStorageSegment(fileName, 'asset');
  return `users/${safeUid}/projects/${safeProject}/${folder}/${Date.now()}-${makeUniqueSuffix()}-${safeName}`;
}

export function uploadProjectAssetToStorage({
  uid,
  projectId,
  folder,
  file,
  fileName,
  contentType,
  onProgress,
  signal,
}) {
  if (!auth.currentUser || !uid || auth.currentUser.uid !== uid) {
    return Promise.reject(new Error('Sign in with the matching Firebase account before uploading assets.'));
  }
  if (!auth.currentUser.emailVerified) {
    return Promise.reject(new Error('Verify your email address before uploading assets to Firebase Storage.'));
  }
  const resolvedName = fileName || file?.name || `${folder}.bin`;
  const resolvedType = contentType || file?.type || 'application/octet-stream';
  let validated;
  try {
    validated = validateProjectUpload({ folder, contentType: resolvedType, sizeBytes: file?.size });
  } catch (err) {
    return Promise.reject(err);
  }

  const objectPath = buildProjectStoragePath(uid, projectId, folder, resolvedName);
  const fileRef = storageRef(storage, objectPath);
  const task = uploadBytesResumable(fileRef, file, {
    contentType: validated.normalizedType,
    customMetadata: {
      ownerId: uid,
      projectId: sanitizeStorageSegment(projectId, 'project'),
      folder,
    },
  });

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      task.cancel();
    };
    if (signal) {
      if (signal.aborted) {
        task.cancel();
        reject(new Error('Upload canceled by user.'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    task.on(
      'state_changed',
      (snapshot) => {
        if (typeof onProgress === 'function' && snapshot.totalBytes > 0) {
          onProgress({
            bytesTransferred: snapshot.bytesTransferred,
            totalBytes: snapshot.totalBytes,
            percent: Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100),
            state: snapshot.state,
          });
        }
      },
      (error) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        const code = error?.code || 'storage/upload-failed';
        reject(new Error(`Storage upload failed (${code}): ${error?.message || String(error)}`));
      },
      async () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        try {
          const downloadUrl = await getDownloadURL(task.snapshot.ref);
          resolve({
            objectPath,
            downloadUrl,
            bucket: defaultStorageBucket,
            contentType: validated.normalizedType,
            sizeBytes: validated.size,
            folder,
          });
        } catch (err) {
          reject(new Error(`Uploaded to ${objectPath} but failed to fetch download URL: ${err?.message || String(err)}`));
        }
      },
    );
  });
}

export async function uploadVideoBlobToDefaultBucket(uid, channelId, contentId, blob, options = {}) {
  if (!auth.currentUser || !uid) {
    throw new Error('Sign in with Firebase before staging video assets to the default bucket.');
  }
  if (options?.useProjectLayout) {
    return uploadProjectAssetToStorage({
      uid,
      projectId: `channel-${channelId}-content-${contentId}`,
      folder: 'exports',
      file: blob,
      fileName: `content-${contentId}.mp4`,
      contentType: 'video/mp4',
      onProgress: options.onProgress,
      signal: options.signal,
    });
  }
  const safeUid = String(uid).replace(/[^a-zA-Z0-9_-]/g, '_');
  const objectPath = `reels/${safeUid}/channel-${channelId}/content-${contentId}-${Date.now()}.mp4`;
  const fileRef = storageRef(storage, objectPath);
  await uploadBytes(fileRef, blob, { contentType: 'video/mp4' });
  const downloadUrl = await getDownloadURL(fileRef);
  return { objectPath, downloadUrl, bucket: defaultStorageBucket };
}

export async function deleteFromDefaultBucket(objectPath) {
  if (!objectPath) return;
  const fileRef = storageRef(storage, objectPath);
  await deleteObject(fileRef).catch(() => {});
}
