import test, { before, after, beforeEach } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  serverTimestamp,
} from 'firebase/firestore';
import {
  ref,
  getBytes,
  uploadBytes,
  deleteObject,
} from 'firebase/storage';

const PROJECT_ID = 'gleaming-dispatch-1kx2q';
const FIRESTORE_RULES = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
const STORAGE_RULES = fs.readFileSync(path.resolve('storage.rules'), 'utf8');

let testEnv;

function validTenant(tenantId, ownerId) {
  return {
    tenantId,
    ownerId,
    name: 'Creator Studio Workspace',
    plan: 'free_autonomous',
    dailyPublishLimit: 3,
    emergencyStop: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function validChannel(tenantId, ownerId) {
  return {
    tenantId,
    ownerId,
    name: 'Demo Channel',
    platform: 'youtube',
    nicheName: 'Tech',
    language: 'English',
    audience: 'Builders',
    contentKind: 'short',
    contentBrief: 'Short cloud engineering explainers.',
    preferredFeedUrl: '',
    tone: 'Practical',
    durationSeconds: 30,
    subtitleStyle: 'Minimal',
    postsPerDay: 1,
    publishWindowStart: '09:00',
    publishWindowEnd: '21:00',
    timezone: 'UTC',
    active: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function validJob(tenantId, ownerId, channelId, status = 'pending') {
  return {
    tenantId,
    ownerId,
    channelId,
    jobType: 'render_local',
    executionTarget: 'local_worker',
    status,
    progress: 0,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: FIRESTORE_RULES,
      host: '127.0.0.1',
      port: 8080,
    },
    storage: {
      rules: STORAGE_RULES,
      host: '127.0.0.1',
      port: 9199,
    },
  });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.clearStorage();
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

test('1. Unauthenticated requests are denied in Firestore and Storage', async () => {
  const ctx = testEnv.unauthenticatedContext();
  await assertFails(getDoc(doc(ctx.firestore(), 'channels/ch_1')));
  await assertFails(setDoc(doc(ctx.firestore(), 'channels/ch_1'), validChannel('ten_a', 'alice')));
  await assertFails(uploadBytes(ref(ctx.storage(), 'users/alice/projects/p1/exports/out.mp4'), new Uint8Array([1, 2, 3]), { contentType: 'video/mp4' }));
  await assertFails(getBytes(ref(ctx.storage(), 'users/alice/projects/p1/exports/out.mp4')));
});

test('2. Unverified email users are denied in Firestore and Storage', async () => {
  const ctx = testEnv.authenticatedContext('unverified', {
    email: 'unverified@example.com',
    email_verified: false,
  });
  await assertFails(setDoc(doc(ctx.firestore(), 'channels/ch_unv'), validChannel('ten_u', 'unverified')));
  await assertFails(uploadBytes(ref(ctx.storage(), 'users/unverified/projects/p1/exports/out.mp4'), new Uint8Array([1, 2, 3]), { contentType: 'video/mp4' }));
});

test('3. Cross-user Firestore and Storage access is denied', async () => {
  const alice = testEnv.authenticatedContext('alice', { email: 'alice@example.com', email_verified: true });
  const bob = testEnv.authenticatedContext('bob', { email: 'bob@example.com', email_verified: true });

  await assertSucceeds(setDoc(doc(alice.firestore(), 'channels/ch_alice'), validChannel('ten_alice', 'alice')));
  await assertFails(getDoc(doc(bob.firestore(), 'channels/ch_alice')));
  await assertFails(updateDoc(doc(bob.firestore(), 'channels/ch_alice'), { name: 'Hijacked', updatedAt: serverTimestamp() }));
  await assertFails(deleteDoc(doc(bob.firestore(), 'channels/ch_alice')));

  await assertSucceeds(uploadBytes(ref(alice.storage(), 'users/alice/projects/p1/thumbnails/t.png'), new Uint8Array([1, 2, 3]), { contentType: 'image/png' }));
  await assertFails(getBytes(ref(bob.storage(), 'users/alice/projects/p1/thumbnails/t.png')));
  await assertFails(deleteObject(ref(bob.storage(), 'users/alice/projects/p1/thumbnails/t.png')));
});

test('4. Cross-tenant Firestore access is denied for non-members', async () => {
  const alice = testEnv.authenticatedContext('alice', { email: 'alice@example.com', email_verified: true });
  const outsider = testEnv.authenticatedContext('outsider', { email: 'outsider@example.com', email_verified: true });

  await assertSucceeds(setDoc(doc(alice.firestore(), 'tenants/ten_alice'), validTenant('ten_alice', 'alice')));
  await assertFails(getDoc(doc(outsider.firestore(), 'tenants/ten_alice')));
  await assertFails(updateDoc(doc(outsider.firestore(), 'tenants/ten_alice'), { name: 'Takeover', updatedAt: serverTimestamp() }));
});

test('5. All 6 server-only secret/credential collections are denied to clients', async () => {
  const alice = testEnv.authenticatedContext('alice', { email: 'alice@example.com', email_verified: true });
  const vaults = [
    'channelCredentials/cred_1',
    'adminCredentials/admin_1',
    'oauthNonces/nonce_1',
    'systemState/runtime',
    'dataDeletionRequests/del_1',
    'schemaMigrations/19',
  ];
  for (const docPath of vaults) {
    await assertFails(getDoc(doc(alice.firestore(), docPath)));
    await assertFails(setDoc(doc(alice.firestore(), docPath), { secret: 'blocked' }));
  }
});

test('6. Client privilege escalation on admins/ is denied', async () => {
  const alice = testEnv.authenticatedContext('alice', { email: 'alice@example.com', email_verified: true });
  await assertFails(setDoc(doc(alice.firestore(), 'admins/alice'), {
    uid: 'alice',
    email: 'alice@example.com',
    createdAt: serverTimestamp(),
  }));
});

test('7. Owner CRUD and paused_emergency status are allowed on jobs/', async () => {
  const alice = testEnv.authenticatedContext('alice', { email: 'alice@example.com', email_verified: true });
  await assertSucceeds(setDoc(doc(alice.firestore(), 'channels/ch_alice'), validChannel('ten_alice', 'alice')));
  await assertSucceeds(setDoc(doc(alice.firestore(), 'jobs/job_1'), validJob('ten_alice', 'alice', 'ch_alice', 'pending')));
  await assertSucceeds(updateDoc(doc(alice.firestore(), 'jobs/job_1'), {
    status: 'paused_emergency',
    updatedAt: serverTimestamp(),
  }));
  await assertFails(updateDoc(doc(alice.firestore(), 'jobs/job_1'), {
    status: 'invalid_state',
    updatedAt: serverTimestamp(),
  }));
});

test('8. Verified tenant member can read tenant and channel but cannot overwrite tenant config', async () => {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'tenants/ten_team'), {
      tenantId: 'ten_team',
      ownerId: 'alice',
      name: 'Team Workspace',
      plan: 'free_autonomous',
      dailyPublishLimit: 3,
      emergencyStop: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await setDoc(doc(db, 'tenantMembers/ten_team_carol'), {
      tenantId: 'ten_team',
      uid: 'carol',
      email: 'carol@example.com',
      role: 'Editor',
      active: true,
      invitedBy: 'alice',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await setDoc(doc(db, 'channels/ch_team'), {
      tenantId: 'ten_team',
      ownerId: 'alice',
      name: 'Team Channel',
      platform: 'youtube',
      nicheName: 'Science',
      language: 'English',
      audience: 'General',
      contentKind: 'short',
      contentBrief: 'Science shorts',
      preferredFeedUrl: '',
      tone: 'Clear',
      durationSeconds: 30,
      subtitleStyle: 'Minimal',
      postsPerDay: 1,
      publishWindowStart: '09:00',
      publishWindowEnd: '21:00',
      timezone: 'UTC',
      active: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  const carol = testEnv.authenticatedContext('carol', { email: 'carol@example.com', email_verified: true });
  await assertSucceeds(getDoc(doc(carol.firestore(), 'tenants/ten_team')));
  await assertSucceeds(getDoc(doc(carol.firestore(), 'channels/ch_team')));
  await assertFails(updateDoc(doc(carol.firestore(), 'tenants/ten_team'), { name: 'Carol Owned', updatedAt: serverTimestamp() }));
});

test('9. agentRuns/{runId}/messages enforces parent ownership and channelId binding', async () => {
  const alice = testEnv.authenticatedContext('alice', { email: 'alice@example.com', email_verified: true });
  const bob = testEnv.authenticatedContext('bob', { email: 'bob@example.com', email_verified: true });

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'agentRuns/run_1'), {
      tenantId: 'ten_alice',
      ownerId: 'alice',
      channelId: 'ch_alice',
      triggerType: 'manual',
      status: 'running',
      createdAt: new Date(),
    });
  });

  await assertSucceeds(setDoc(doc(alice.firestore(), 'agentRuns/run_1/messages/msg_1'), {
    ownerId: 'alice',
    channelId: 'ch_alice',
    role: 'user',
    text: 'Plan a 30s explainer.',
    createdAt: serverTimestamp(),
  }));
  await assertFails(setDoc(doc(alice.firestore(), 'agentRuns/run_1/messages/msg_bad_channel'), {
    ownerId: 'alice',
    channelId: 'ch_other',
    role: 'user',
    text: 'Mismatched channel.',
    createdAt: serverTimestamp(),
  }));
  await assertFails(getDoc(doc(bob.firestore(), 'agentRuns/run_1/messages/msg_1')));
});

test('10. Storage structured project paths enforce MIME type and per-folder size limits', async () => {
  const alice = testEnv.authenticatedContext('alice', { email: 'alice@example.com', email_verified: true });

  await assertSucceeds(uploadBytes(
    ref(alice.storage(), 'users/alice/projects/proj_1/subtitles/captions.vtt'),
    new TextEncoder().encode('WEBVTT\n\n00:00.000 --> 00:02.000\nHello'),
    { contentType: 'text/vtt' },
  ));
  await assertFails(uploadBytes(
    ref(alice.storage(), 'users/alice/projects/proj_1/subtitles/bad.exe'),
    new Uint8Array([1, 2, 3]),
    { contentType: 'application/octet-stream' },
  ));
  await assertFails(uploadBytes(
    ref(alice.storage(), 'users/alice/projects/proj_1/subtitles/huge.vtt'),
    new Uint8Array(2 * 1024 * 1024 + 10),
    { contentType: 'text/vtt' },
  ));
});

test('11. Storage legacy reels/{uid}/ path allows owner and denies other users', async () => {
  const alice = testEnv.authenticatedContext('alice', { email: 'alice@example.com', email_verified: true });
  const bob = testEnv.authenticatedContext('bob', { email: 'bob@example.com', email_verified: true });

  await assertSucceeds(uploadBytes(
    ref(alice.storage(), 'reels/alice/clip.mp4'),
    new Uint8Array([1, 2, 3, 4]),
    { contentType: 'video/mp4' },
  ));
  await assertSucceeds(getBytes(ref(alice.storage(), 'reels/alice/clip.mp4')));
  await assertFails(getBytes(ref(bob.storage(), 'reels/alice/clip.mp4')));
});
