import {
  auth,
  syncWorkspaceToFirestore,
  uploadProjectAssetToStorage,
  uploadVideoBlobToDefaultBucket,
  validateProjectUpload,
  buildProjectStoragePath,
  PROJECT_STORAGE_RULES,
} from './firebase.js';

export const SUPPORTED_DATA_BACKENDS = Object.freeze(['sqlite', 'dual', 'firestore']);

export const CLIENT_SDK_SYNC_COLLECTIONS = Object.freeze([
  'userSettings',
  'channels',
  'trends',
  'contentDrafts',
  'publishedPosts',
]);

export function normalizeDataBackend(raw) {
  const val = String(raw || 'sqlite').trim().toLowerCase();
  return SUPPORTED_DATA_BACKENDS.includes(val) ? val : 'sqlite';
}

/**
 * Browser-side repository adapter for Starter Tier.
 * Backend SQLite remains authoritative for server routes, OAuth vaults, jobs, and windows-worker.
 * Client SDK Firestore sync only activates for explicitly supported collections when mode !== 'sqlite'
 * and the current Firebase Auth user is signed in with a verified email.
 */
export function createClientWorkspaceRepository(mode = 'sqlite') {
  const dataBackend = normalizeDataBackend(mode);
  return {
    mode: dataBackend,
    supportedCollections: CLIENT_SDK_SYNC_COLLECTIONS,
    isClientSyncEnabled() {
      return (
        (dataBackend === 'dual' || dataBackend === 'firestore') &&
        Boolean(auth.currentUser?.emailVerified)
      );
    },
    async syncWorkspace(uid, exported, syncState) {
      if (!this.isClientSyncEnabled()) {
        return { synced: false, reason: dataBackend === 'sqlite' ? 'DATA_BACKEND=sqlite' : 'unverified_or_signed_out' };
      }
      await syncWorkspaceToFirestore(uid, exported, syncState);
      return { synced: true, collections: CLIENT_SDK_SYNC_COLLECTIONS };
    },
    validateProjectUpload,
    buildProjectStoragePath,
    projectStorageRules: PROJECT_STORAGE_RULES,
    uploadProjectAsset: uploadProjectAssetToStorage,
    uploadVideoBlobLegacy: uploadVideoBlobToDefaultBucket,
  };
}
