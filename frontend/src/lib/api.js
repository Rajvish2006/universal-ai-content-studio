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
  const targetUrl = apiPath.startsWith('/api') ? apiPath : BASE + apiPath;
  const doFetch = async (forceRefresh = false) => {
    const token = await getFreshIdToken(forceRefresh);
    return fetch(targetUrl, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  };

  let res = await doFetch(false);
  if (res.status === 401 && !customSessionToken && auth.currentUser) {
    try {
      res = await doFetch(true);
    } catch {
      // keep original 401 response
    }
  }
  if (res.status >= 500 && res.status <= 504) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    res = await doFetch(false);
  }

  if (!res.ok) {
    const rawText = await res.text().catch(() => '');
    let detail = '';
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed.detail === 'string') detail = parsed.detail;
    } catch {
      // response was not JSON (e.g. proxy HTML error)
    }
    throw new Error(detail || `Failed to load media (${res.status})`);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    throw new Error('Media endpoint returned HTML instead of media content.');
  }

  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function fetchSignedMediaUrl(channelId, contentId) {
  const data = await api(`/exports/${channelId}/${contentId}/media-token`, { method: 'POST' });
  if (data && typeof data.url === 'string' && data.url) {
    return data.url;
  }
  throw new Error('Could not obtain streamable media URL.');
}

export async function streamApi(path, options = {}, onEvent) {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  const token = await getFreshIdToken(false);
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let res = await fetch(BASE + path, { ...options, headers });
  if (res.status === 401 && !customSessionToken && auth.currentUser) {
    try {
      const refreshedToken = await getFreshIdToken(true);
      if (refreshedToken) {
        headers.Authorization = `Bearer ${refreshedToken}`;
        res = await fetch(BASE + path, { ...options, headers });
      }
    } catch {
      // ignore
    }
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail || `Stream request failed (${res.status})`);
  }

  const reader = res.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let buffer = '';
  let finalPayload = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nlIdx;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed?.type === 'done' && parsed.payload) {
        finalPayload = parsed.payload;
      }
      if (parsed?.type === 'error') {
        throw new Error(parsed.detail || 'Stream error');
      }
      onEvent?.(parsed);
    }
  }
  if (buffer.trim()) {
    try {
      const parsed = JSON.parse(buffer.trim());
      if (parsed?.type === 'done' && parsed.payload) finalPayload = parsed.payload;
      if (parsed?.type === 'error') throw new Error(parsed.detail || 'Stream error');
      onEvent?.(parsed);
    } catch (e) {
      if (e instanceof Error && e.message && !e.message.includes('JSON')) throw e;
    }
  }
  return finalPayload;
}
