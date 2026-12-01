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
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  serverTimestamp,
} from 'firebase/firestore';
import {
  getStorage,
  ref as storageRef,
  uploadBytes,
  getDownloadURL,
  deleteObject,
} from 'firebase/storage';
import firebaseConfig from '../../../firebase-applet-config.json';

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

export async function uploadVideoBlobToDefaultBucket(uid, channelId, contentId, blob) {
  if (!auth.currentUser || !uid) {
    throw new Error('Sign in with Firebase before staging video assets to the default bucket.');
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
