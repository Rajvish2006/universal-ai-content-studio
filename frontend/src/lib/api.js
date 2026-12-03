import { auth } from './firebase';

const BASE = '/api';

let onSessionExpiredCallback = null;
// Strictly kept in React/JS memory only — never written to localStorage or sessionStorage
let customSessionToken = null;

export function setCustomAuthToken(token) {
  customSessionToken = token || null;
}

export function getCustomAuthToken() {
  return customSessionToken;
}

export function setSessionExpiredHandler(fn) {
  onSessionExpiredCallback = fn;
}

export async function getFreshIdToken(forceRefresh = false) {
  if (customSessionToken) return customSessionToken;
  if (!auth.currentUser) return null;
  return auth.currentUser.getIdToken(forceRefresh);
}

export async function api(path, options = {}) {
  const isFormData = options.body instanceof FormData;
  const headers = {
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    ...(options.headers || {}),
  };

  const token = await getFreshIdToken(false);
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let res = await fetch(BASE + path, { ...options, headers });

  // Retry once with refreshed Firebase ID token if 401 occurs while using Firebase Auth
  if (res.status === 401 && !customSessionToken && auth.currentUser) {
    try {
      const refreshedToken = await getFreshIdToken(true);
      if (refreshedToken) {
        headers.Authorization = `Bearer ${refreshedToken}`;
        res = await fetch(BASE + path, { ...options, headers });
      }
    } catch {
      // ignore refresh failure
    }
  }

  if (res.status === 401 && onSessionExpiredCallback && !options.skipAuthExpiredHandler) {
    if (customSessionToken) {
      customSessionToken = null;
    }
    onSessionExpiredCallback('Your session expired or was reset. Please sign in again.');
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail || `Request failed (${res.status})`);
  }
  return res.json();
}

export async function fetchAuthenticatedBlobUrl(apiPath) {
  const token = await getFreshIdToken(false);
  const res = await fetch(apiPath.startsWith('/api') ? apiPath : BASE + apiPath, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail || `Failed to load media (${res.status})`);
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}
