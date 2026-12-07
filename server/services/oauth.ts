import type Database from 'better-sqlite3';
import { config, isAllowedAppOrigin, redactSecrets } from '../config.ts';
import { addOwnerLog, nowIso } from '../db.ts';
import { decryptJson, encryptJson, signOAuthState, verifyOAuthState } from '../security.ts';

export interface StoredOAuthTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  obtained_at: string;
}

export function isLegacyDeadPort8000Redirect(uri: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost):8000(\/|$)/i.test(uri.trim());
}

export function getRedirectUri(platform: 'youtube' | 'instagram', originFromRequest?: string): string {
  const explicitOverride = (platform === 'youtube' ? config.googleRedirectUri : config.metaRedirectUri).trim();
  if (explicitOverride && !isLegacyDeadPort8000Redirect(explicitOverride)) {
    return explicitOverride.replace(/\/+$/, '');
  }
  const cleanOrigin = (originFromRequest || '').trim().replace(/\/+$/, '');
  const trustedOrigin = cleanOrigin && isAllowedAppOrigin(cleanOrigin) ? cleanOrigin : '';
  const base = (trustedOrigin || config.appUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  return `${base}/api/oauth/${platform}/callback`;
}

export function startChannelOAuth(
  db: Database.Database,
  ownerUid: string,
  channelId: number,
  platform: 'youtube' | 'instagram',
  originFromRequest?: string,
): { authUrl: string; redirectUri: string } {
  const channel = db
    .prepare('SELECT id, platform FROM channels WHERE id = ? AND owner_uid = ?')
    .get(channelId, ownerUid) as { id: number; platform: string } | undefined;

  if (!channel || channel.platform !== platform) {
    throw Object.assign(new Error(`Select an existing ${platform} channel profile that you own.`), { status: 404 });
  }

  const redirectUri = getRedirectUri(platform, originFromRequest);

  if (platform === 'youtube') {
    if (!config.googleClientId || !config.googleClientSecret) {
      throw Object.assign(
        new Error('Google OAuth credentials (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) are not configured on the server.'),
        { status: 503 },
      );
    }
    const { state, nonce, exp } = signOAuthState({ platform: 'youtube', channelId, ownerUid, redirectUri });
    db.prepare(
      'INSERT INTO oauth_nonces (nonce, owner_uid, channel_id, platform, expires_at, consumed) VALUES (?, ?, ?, ?, ?, 0)',
    ).run(nonce, ownerUid, channelId, 'youtube', exp);

    const params = new URLSearchParams({
      client_id: config.googleClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: [
        'https://www.googleapis.com/auth/youtube.upload',
        'https://www.googleapis.com/auth/youtube.readonly',
        'https://www.googleapis.com/auth/youtube.force-ssl',
        'https://www.googleapis.com/auth/yt-analytics.readonly',
      ].join(' '),
      access_type: 'offline',
      include_granted_scopes: 'true',
      prompt: 'consent',
      state,
    });
    return {
      authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
      redirectUri,
    };
  }

  if (!config.metaAppId || !config.metaAppSecret) {
    throw Object.assign(
      new Error('Meta OAuth credentials (META_APP_ID / META_APP_SECRET) are not configured on the server.'),
      { status: 503 },
    );
  }
  const { state, nonce, exp } = signOAuthState({ platform: 'instagram', channelId, ownerUid, redirectUri });
  db.prepare(
    'INSERT INTO oauth_nonces (nonce, owner_uid, channel_id, platform, expires_at, consumed) VALUES (?, ?, ?, ?, ?, 0)',
  ).run(nonce, ownerUid, channelId, 'instagram', exp);

  const cleanClientId = config.metaAppId.trim();
  const params = new URLSearchParams({
    client_id: cleanClientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'instagram_business_basic,instagram_business_content_publish,instagram_business_manage_insights',
    state,
  });
  return {
    authUrl: `https://www.instagram.com/oauth/authorize?${params.toString()}`,
    redirectUri,
  };
}

export async function handleOAuthCallback(
  db: Database.Database,
  platform: 'youtube' | 'instagram',
  query: { state?: string; code?: string; error?: string; error_description?: string; error_reason?: string },
): Promise<{ channelId: number; ownerUid: string; accountLabel: string; platform: string }> {
  const stateRaw = String(query.state || '');
  if (!stateRaw) {
    throw Object.assign(new Error('Missing OAuth state parameter.'), { status: 400 });
  }

  const parsedState = verifyOAuthState(stateRaw, platform);
  const nonceRow = db
    .prepare('SELECT * FROM oauth_nonces WHERE nonce = ?')
    .get(parsedState.nonce) as
    | { nonce: string; owner_uid: string; channel_id: number; platform: string; expires_at: number; consumed: number }
    | undefined;

  if (
    !nonceRow ||
    nonceRow.consumed === 1 ||
    nonceRow.owner_uid !== parsedState.ownerUid ||
    nonceRow.channel_id !== parsedState.channelId ||
    nonceRow.platform !== platform
  ) {
    throw Object.assign(new Error('OAuth state nonce is invalid, already used, or mismatched.'), { status: 400 });
  }

  db.prepare('UPDATE oauth_nonces SET consumed = 1 WHERE nonce = ?').run(parsedState.nonce);

  if (query.error) {
    const desc = redactSecrets(query.error_description || query.error_reason || query.error);
    addOwnerLog(
      db,
      parsedState.ownerUid,
      'oauth',
      `${platform} OAuth authorization canceled or denied: ${desc}`,
      parsedState.channelId,
      'WARN',
    );
    throw Object.assign(
      new Error(`Authorization was canceled or denied by ${platform}: ${desc}`),
      { status: 400 },
    );
  }

  const code = String(query.code || '').replace(/#_$/, '').trim();
  if (!code) {
    throw Object.assign(new Error(`${platform} did not return an authorization code.`), { status: 400 });
  }

  const channel = db
    .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
    .get(parsedState.channelId, parsedState.ownerUid) as { id: number; platform: string; name: string } | undefined;

  if (!channel || channel.platform !== platform) {
    throw Object.assign(new Error('Target channel profile no longer exists for this user.'), { status: 404 });
  }

  const now = nowIso();

  if (platform === 'youtube') {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: config.googleClientId,
        client_secret: config.googleClientSecret,
        redirect_uri: parsedState.redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    if (!tokenRes.ok) {
      const errBody = redactSecrets(await tokenRes.text().catch(() => ''));
      throw Object.assign(new Error(`Google token exchange failed (${tokenRes.status}): ${errBody.slice(0, 200)}`), {
        status: 400,
      });
    }
    const tokenData = (await tokenRes.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      token_type?: string;
    };

    const chRes = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!chRes.ok) {
      throw Object.assign(new Error('Connected Google account failed to query YouTube channels (check youtube.readonly permission).'), {
        status: 400,
      });
    }
    const chData = (await chRes.json()) as { items?: Array<{ id: string; snippet?: { title?: string } }> };
    const item = chData.items?.[0];
    if (!item) {
      throw Object.assign(new Error('No YouTube channel exists on this Google account.'), { status: 400 });
    }

    const grantedScopes = String(tokenData.scope || '');
    const expiresAt = tokenData.expires_in
      ? new Date(Date.now() + tokenData.expires_in * 1000).toISOString()
      : null;

    const encrypted = encryptJson({
      ...tokenData,
      obtained_at: now,
    } satisfies StoredOAuthTokens);

    const accountLabel = item.snippet?.title || item.id;
    db.prepare(
      `INSERT INTO platform_accounts (owner_uid, channel_id, platform, connected, account_id, account_label, account_type, granted_scopes, token_ciphertext, expires_at, last_refreshed_at, last_error, updated_at)
       VALUES (?, ?, 'youtube', 1, ?, ?, 'youtube_channel', ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(channel_id) DO UPDATE SET
         connected = 1,
         account_id = excluded.account_id,
         account_label = excluded.account_label,
         account_type = excluded.account_type,
         granted_scopes = excluded.granted_scopes,
         token_ciphertext = excluded.token_ciphertext,
         expires_at = excluded.expires_at,
         last_refreshed_at = excluded.last_refreshed_at,
         last_error = NULL,
         updated_at = excluded.updated_at`,
    ).run(parsedState.ownerUid, channel.id, item.id, accountLabel, grantedScopes, encrypted, expiresAt, now, now);

    db.prepare('UPDATE channels SET external_id = ?, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
      item.id,
      now,
      channel.id,
      parsedState.ownerUid,
    );
    addOwnerLog(db, parsedState.ownerUid, 'oauth', `YouTube channel "${accountLabel}" connected via OAuth.`, channel.id);
    return { channelId: channel.id, ownerUid: parsedState.ownerUid, accountLabel, platform: 'youtube' };
  }

  // Instagram Login API flow
  const tokenRes = await fetch('https://api.instagram.com/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.metaAppId,
      client_secret: config.metaAppSecret,
      grant_type: 'authorization_code',
      redirect_uri: parsedState.redirectUri,
      code,
    }),
  });
  if (!tokenRes.ok) {
    const errBody = redactSecrets(await tokenRes.text().catch(() => ''));
    throw Object.assign(new Error(`Meta token exchange failed (${tokenRes.status}): ${errBody.slice(0, 200)}`), {
      status: 400,
    });
  }
  const shortTokenData = (await tokenRes.json()) as {
    access_token: string;
    user_id?: string | number;
    permissions?: string[];
  };

  // Exchange short-lived token for 60-day long-lived Instagram user token when supported
  let finalToken = shortTokenData.access_token;
  let expiresIn = 3600;
  try {
    const llRes = await fetch(
      `https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(
        config.metaAppSecret,
      )}&access_token=${encodeURIComponent(shortTokenData.access_token)}`,
    );
    if (llRes.ok) {
      const llJson = (await llRes.json()) as { access_token?: string; expires_in?: number };
      if (llJson.access_token) {
        finalToken = llJson.access_token;
        expiresIn = llJson.expires_in || 5184000;
      }
    }
  } catch {
    // keep short-lived token if long-lived exchange isn't enabled
  }

  const profileRes = await fetch(
    `https://graph.instagram.com/${config.metaApiVersion}/me?fields=user_id,username,account_type&access_token=${encodeURIComponent(
      finalToken,
    )}`,
  );
  if (!profileRes.ok) {
    throw Object.assign(new Error('Failed to fetch Instagram account profile (check instagram_business_basic permission).'), {
      status: 400,
    });
  }
  const profileData = (await profileRes.json()) as {
    user_id?: string;
    id?: string;
    username?: string;
    account_type?: string;
  };
  if (profileData.account_type && !['BUSINESS', 'MEDIA_CREATOR'].includes(profileData.account_type)) {
    throw Object.assign(
      new Error(
        `Account "@${profileData.username || 'unknown'}" has account_type=${profileData.account_type}. Instagram Reel API publishing requires an eligible Business or Creator professional account.`,
      ),
      { status: 400 },
    );
  }

  const igUserId = String(profileData.user_id || profileData.id || shortTokenData.user_id || '');
  const accountLabel = profileData.username ? `@${profileData.username}` : igUserId;
  const grantedScopes = Array.isArray(shortTokenData.permissions)
    ? shortTokenData.permissions.join(',')
    : 'instagram_business_basic,instagram_business_content_publish';
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  const encrypted = encryptJson({
    access_token: finalToken,
    expires_in: expiresIn,
    scope: grantedScopes,
    obtained_at: now,
  } satisfies StoredOAuthTokens);

  db.prepare(
    `INSERT INTO platform_accounts (owner_uid, channel_id, platform, connected, account_id, account_label, account_type, granted_scopes, token_ciphertext, expires_at, last_refreshed_at, last_error, updated_at)
     VALUES (?, ?, 'instagram', 1, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(channel_id) DO UPDATE SET
       connected = 1,
       account_id = excluded.account_id,
       account_label = excluded.account_label,
       account_type = excluded.account_type,
       granted_scopes = excluded.granted_scopes,
       token_ciphertext = excluded.token_ciphertext,
       expires_at = excluded.expires_at,
       last_refreshed_at = excluded.last_refreshed_at,
       last_error = NULL,
       updated_at = excluded.updated_at`,
  ).run(
    parsedState.ownerUid,
    channel.id,
    igUserId,
    accountLabel,
    profileData.account_type || 'MEDIA_CREATOR',
    grantedScopes,
    encrypted,
    expiresAt,
    now,
    now,
  );

  db.prepare('UPDATE channels SET external_id = ?, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
    igUserId,
    now,
    channel.id,
    parsedState.ownerUid,
  );
  addOwnerLog(db, parsedState.ownerUid, 'oauth', `Instagram professional account "${accountLabel}" connected.`, channel.id);
  return { channelId: channel.id, ownerUid: parsedState.ownerUid, accountLabel, platform: 'instagram' };
}

export async function ensureValidAccessToken(
  db: Database.Database,
  ownerUid: string,
  channelId: number,
): Promise<{ accessToken: string; accountId: string; grantedScopes: string; accountType: string }> {
  const row = db
    .prepare('SELECT * FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
    .get(channelId, ownerUid) as
    | {
        channel_id: number;
        platform: 'youtube' | 'instagram';
        connected: number;
        account_id: string;
        account_type: string;
        granted_scopes: string;
        token_ciphertext: string | null;
        expires_at: string | null;
      }
    | undefined;

  if (!row || !row.connected || !row.token_ciphertext) {
    throw Object.assign(new Error('Platform account is not connected. Authorize via OAuth first.'), { status: 409 });
  }

  let tokens: StoredOAuthTokens | null = null;
  try {
    tokens = decryptJson<StoredOAuthTokens>(row.token_ciphertext);
  } catch (err) {
    db.prepare('UPDATE platform_accounts SET last_error = ?, updated_at = ? WHERE channel_id = ?').run(
      'Stored token decryption failed (check APP_SECRET). Reconnect account.',
      nowIso(),
      channelId,
    );
    throw Object.assign(
      new Error('Stored OAuth token could not be decrypted with the current APP_SECRET. Reconnect this account.'),
      { status: 409 },
    );
  }

  if (!tokens?.access_token) {
    throw Object.assign(new Error('OAuth access token is missing. Reconnect this account.'), { status: 409 });
  }

  const expiresSoon = row.expires_at ? new Date(row.expires_at).getTime() - Date.now() < 120_000 : false;
  if (!expiresSoon) {
    return {
      accessToken: tokens.access_token,
      accountId: row.account_id,
      grantedScopes: row.granted_scopes,
      accountType: row.account_type,
    };
  }

  // Attempt token refresh
  if (row.platform === 'youtube' && tokens.refresh_token && config.googleClientId && config.googleClientSecret) {
    const refreshRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.googleClientId,
        client_secret: config.googleClientSecret,
        refresh_token: tokens.refresh_token,
        grant_type: 'refresh_token',
      }),
    });
    if (!refreshRes.ok) {
      const msg = 'YouTube OAuth refresh failed or access was revoked. Reconnect this channel.';
      db.prepare('UPDATE platform_accounts SET connected = 0, last_error = ?, updated_at = ? WHERE channel_id = ?').run(
        msg,
        nowIso(),
        channelId,
      );
      throw Object.assign(new Error(msg), { status: 401 });
    }
    const refreshed = (await refreshRes.json()) as { access_token: string; expires_in?: number; scope?: string };
    const now = nowIso();
    const updatedTokens: StoredOAuthTokens = {
      ...tokens,
      access_token: refreshed.access_token,
      expires_in: refreshed.expires_in,
      scope: refreshed.scope || tokens.scope,
      obtained_at: now,
    };
    const nextExp = refreshed.expires_in ? new Date(Date.now() + refreshed.expires_in * 1000).toISOString() : null;
    db.prepare(
      'UPDATE platform_accounts SET token_ciphertext = ?, expires_at = ?, last_refreshed_at = ?, last_error = NULL, updated_at = ? WHERE channel_id = ?',
    ).run(encryptJson(updatedTokens), nextExp, now, now, channelId);
    return {
      accessToken: refreshed.access_token,
      accountId: row.account_id,
      grantedScopes: updatedTokens.scope || row.granted_scopes,
      accountType: row.account_type,
    };
  }

  if (row.platform === 'instagram') {
    const refreshRes = await fetch(
      `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(
        tokens.access_token,
      )}`,
    );
    if (!refreshRes.ok) {
      const msg = 'Instagram OAuth token expired or was revoked. Reconnect this account.';
      db.prepare('UPDATE platform_accounts SET connected = 0, last_error = ?, updated_at = ? WHERE channel_id = ?').run(
        msg,
        nowIso(),
        channelId,
      );
      throw Object.assign(new Error(msg), { status: 401 });
    }
    const refreshed = (await refreshRes.json()) as { access_token: string; expires_in?: number };
    const now = nowIso();
    const updatedTokens: StoredOAuthTokens = {
      ...tokens,
      access_token: refreshed.access_token,
      expires_in: refreshed.expires_in,
      obtained_at: now,
    };
    const nextExp = refreshed.expires_in ? new Date(Date.now() + refreshed.expires_in * 1000).toISOString() : null;
    db.prepare(
      'UPDATE platform_accounts SET token_ciphertext = ?, expires_at = ?, last_refreshed_at = ?, last_error = NULL, updated_at = ? WHERE channel_id = ?',
    ).run(encryptJson(updatedTokens), nextExp, now, now, channelId);
    return {
      accessToken: refreshed.access_token,
      accountId: row.account_id,
      grantedScopes: row.granted_scopes,
      accountType: row.account_type,
    };
  }

  const msg = `${row.platform} OAuth token expired and cannot be refreshed automatically. Reconnect your account.`;
  db.prepare('UPDATE platform_accounts SET connected = 0, last_error = ?, updated_at = ? WHERE channel_id = ?').run(
    msg,
    nowIso(),
    channelId,
  );
  throw Object.assign(new Error(msg), { status: 401 });
}

export async function disconnectChannelAccount(
  db: Database.Database,
  ownerUid: string,
  channelId: number,
): Promise<void> {
  const account = db
    .prepare('SELECT * FROM platform_accounts WHERE channel_id = ? AND owner_uid = ?')
    .get(channelId, ownerUid) as
    | { platform: string; token_ciphertext: string | null }
    | undefined;

  if (!account) {
    throw Object.assign(new Error('Channel connection not found.'), { status: 404 });
  }

  // Best-effort upstream revocation for Google tokens
  if (account.platform === 'youtube' && account.token_ciphertext) {
    try {
      const tokens = decryptJson<StoredOAuthTokens>(account.token_ciphertext);
      const tokenToRevoke = tokens?.refresh_token || tokens?.access_token;
      if (tokenToRevoke) {
        await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tokenToRevoke)}`, {
          method: 'POST',
        }).catch(() => {});
      }
    } catch {
      // Proceed to purge local encrypted token regardless
    }
  }

  const now = nowIso();
  db.prepare(
    `UPDATE platform_accounts
     SET connected = 0, account_id = '', account_label = '', account_type = '',
         granted_scopes = '', token_ciphertext = NULL, expires_at = NULL, last_error = NULL, updated_at = ?
     WHERE channel_id = ? AND owner_uid = ?`,
  ).run(now, channelId, ownerUid);
  db.prepare('UPDATE channels SET external_id = NULL, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
    now,
    channelId,
    ownerUid,
  );
  addOwnerLog(db, ownerUid, 'oauth', `Disconnected ${account.platform} account and removed encrypted tokens.`, channelId);
}
