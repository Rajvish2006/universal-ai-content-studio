import type Database from 'better-sqlite3';
import { config, isAllowedAppOrigin, redactSecrets } from '../config.ts';
import { addOwnerLog, nowIso } from '../db.ts';
import { assertSafeExternalHttpUrl, decryptJson, encryptJson, safeFetchExternalUrl, signOAuthState, verifyOAuthState } from '../security.ts';

export interface StoredOAuthTokens {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  graph_host?: 'graph.instagram.com' | 'graph.facebook.com';
  webhook_url?: string;
  mode?: 'oauth' | 'facebook_oauth' | 'server_token' | 'webhook_bridge';
  page_id?: string;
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

function resolveInstagramLoginCreds(): { appId: string; appSecret: string } {
  return {
    appId: (config.instagramAppId || config.metaAppId || '').trim(),
    appSecret: (config.instagramAppSecret || config.metaAppSecret || '').trim(),
  };
}

function resolveFacebookAppCreds(fbAppIdOverride?: string): { appId: string; appSecret: string } {
  return {
    appId: (fbAppIdOverride || config.metaAppId || '').trim(),
    appSecret: (config.metaAppSecret || '').trim(),
  };
}

export function getMetaOAuthDiagnostics(fbConfigIdOverride?: string, fbAppIdOverride?: string): {
  configured: boolean;
  app_id_valid: boolean;
  fb_oauth_ready: boolean;
  fb_sdk_ready: boolean;
  fb_app_id_configured: boolean;
  fb_secret_configured: boolean;
  fb_config_id_configured: boolean;
  issue: string | null;
} {
  const { appId, appSecret } = resolveInstagramLoginCreds();
  const fb = resolveFacebookAppCreds(fbAppIdOverride);
  const fbAppValid = Boolean(fb.appId && /^\d{6,30}$/.test(fb.appId));
  const fbSecretConfigured = Boolean(fb.appSecret);
  const fbOAuthReady = Boolean(fbAppValid && fbSecretConfigured);
  const hasFbConfigId = Boolean((fbConfigIdOverride || config.metaFbConfigId || '').trim());
  const fbSdkReady = Boolean(fbAppValid && hasFbConfigId);
  if (!appId || !appSecret) {
    return {
      configured: false,
      app_id_valid: false,
      fb_oauth_ready: fbOAuthReady,
      fb_sdk_ready: fbSdkReady,
      fb_app_id_configured: fbAppValid,
      fb_secret_configured: fbSecretConfigured,
      fb_config_id_configured: hasFbConfigId,
      issue: 'META_APP_ID / META_APP_SECRET are not configured. You can connect immediately with Use Webhook (Make/Zapier/n8n) instead.',
    };
  }
  if (!/^\d{6,30}$/.test(appId)) {
    return {
      configured: true,
      app_id_valid: false,
      fb_oauth_ready: fbOAuthReady,
      fb_sdk_ready: fbSdkReady,
      fb_app_id_configured: fbAppValid,
      fb_secret_configured: fbSecretConfigured,
      fb_config_id_configured: hasFbConfigId,
      issue:
        'META_APP_ID (or INSTAGRAM_APP_ID) must be the numeric Instagram App ID from Products -> Instagram -> API setup with Instagram login.',
    };
  }
  return {
    configured: true,
    app_id_valid: true,
    fb_oauth_ready: fbOAuthReady,
    fb_sdk_ready: fbSdkReady,
    fb_app_id_configured: fbAppValid,
    fb_secret_configured: fbSecretConfigured,
    fb_config_id_configured: hasFbConfigId,
    issue: null,
  };
}

export function startChannelOAuth(
  db: Database.Database,
  ownerUid: string,
  channelId: number,
  platform: 'youtube' | 'instagram',
  originFromRequest?: string,
  authMethod: 'instagram' | 'facebook' = 'instagram',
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

  const fbSettingsRow =
    authMethod === 'facebook'
      ? (db
          .prepare('SELECT meta_fb_config_id, meta_fb_app_id FROM user_settings WHERE owner_uid = ?')
          .get(ownerUid) as { meta_fb_config_id?: string; meta_fb_app_id?: string } | undefined)
      : undefined;

  const creds =
    authMethod === 'facebook'
      ? resolveFacebookAppCreds(fbSettingsRow?.meta_fb_app_id)
      : resolveInstagramLoginCreds();
  const cleanClientId = creds.appId;
  const cleanClientSecret = creds.appSecret;
  if (!cleanClientId || !cleanClientSecret) {
    throw Object.assign(
      new Error(
        authMethod === 'facebook'
          ? 'Meta OAuth credentials (META_APP_ID / META_APP_SECRET) are not configured on the server.'
          : 'Instagram OAuth credentials (INSTAGRAM_APP_ID / META_APP_ID & Secret) are not configured on the server.',
      ),
      { status: 503 },
    );
  }
  if (!/^\d{6,30}$/.test(cleanClientId)) {
    throw Object.assign(
      new Error(
        authMethod === 'facebook'
          ? 'Invalid META_APP_ID format. Paste the numeric Facebook App ID from App Settings -> Basic (do not paste a URL).'
          : 'Invalid Instagram App ID format. Paste the numeric Instagram App ID from Meta Developer Portal -> Instagram -> API setup with Instagram login (do not paste a URL).',
      ),
      { status: 422 },
    );
  }
  const { state, nonce, exp } = signOAuthState({
    platform: 'instagram',
    authMethod: authMethod === 'facebook' ? 'facebook' : 'instagram',
    channelId,
    ownerUid,
    redirectUri,
  });
  db.prepare(
    'INSERT INTO oauth_nonces (nonce, owner_uid, channel_id, platform, expires_at, consumed) VALUES (?, ?, ?, ?, ?, 0)',
  ).run(nonce, ownerUid, channelId, 'instagram', exp);

  if (authMethod === 'facebook') {
    const effectiveFbConfigId = (fbSettingsRow?.meta_fb_config_id || config.metaFbConfigId || '').trim();
    const params = new URLSearchParams({
      client_id: cleanClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      state,
    });
    if (effectiveFbConfigId) {
      params.set('config_id', effectiveFbConfigId);
      params.set('override_default_response_type', 'true');
      params.set('extras', JSON.stringify({ setup: {}, featureType: '', sessionInfoVersion: '3' }));
    } else {
      params.set('scope', 'instagram_basic,instagram_content_publish,pages_show_list,pages_read_engagement');
    }
    return {
      authUrl: `https://www.facebook.com/${config.metaApiVersion}/dialog/oauth?${params.toString()}`,
      redirectUri,
    };
  }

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
  fetchFn: typeof fetch = fetch,
): Promise<{ channelId: number; ownerUid: string; accountLabel: string; platform: string; targetOrigin: string }> {
  const stateRaw = String(query.state || '');
  if (!stateRaw) {
    throw Object.assign(new Error('Missing OAuth state parameter.'), { status: 400 });
  }

  const parsedState = verifyOAuthState(stateRaw, platform);
  let targetOrigin = '';
  try {
    const derived = new URL(parsedState.redirectUri).origin;
    if (isAllowedAppOrigin(derived)) targetOrigin = derived;
  } catch {
    targetOrigin = '';
  }
  const withOrigin = <T extends Error>(err: T): T & { targetOrigin?: string } =>
    Object.assign(err, targetOrigin ? { targetOrigin } : {});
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
    throw withOrigin(Object.assign(new Error('OAuth state nonce is invalid, already used, or mismatched.'), { status: 400 }));
  }

  db.prepare('UPDATE oauth_nonces SET consumed = 1 WHERE nonce = ?').run(parsedState.nonce);

  const recordCallbackFailure = (errMessage: string, level: 'WARN' | 'ERROR' = 'ERROR') => {
    const cleanMsg = redactSecrets(errMessage).slice(0, 500);
    addOwnerLog(db, parsedState.ownerUid, 'oauth', `${platform} OAuth failed: ${cleanMsg}`, parsedState.channelId, level);
    try {
      db.prepare('UPDATE platform_accounts SET last_error = ?, updated_at = ? WHERE channel_id = ? AND owner_uid = ?').run(
        cleanMsg,
        nowIso(),
        parsedState.channelId,
        parsedState.ownerUid,
      );
    } catch {
      // ignore if account row does not exist yet
    }
  };

  if (query.error) {
    const desc = redactSecrets(query.error_description || query.error_reason || query.error);
    let hint = '';
    if (platform === 'instagram' && /invalid\s*platform\s*app|invalid_request/i.test(desc)) {
      hint =
        ' Use the Instagram App ID (from Products -> Instagram -> API setup with Instagram login) as INSTAGRAM_APP_ID / META_APP_ID instead of the Facebook App ID, OR connect without Meta OAuth via Use Webhook (Make/Zapier/n8n).';
    } else if (platform === 'instagram' && /invalid\s*scopes/i.test(desc)) {
      hint =
        ' Your Facebook App does not have Instagram Graph permissions or requires META_FB_CONFIG_ID (Facebook Login for Business). Use Webhook Bridge (Make/Zapier/n8n) or Server IG Token (INSTAGRAM_ACCESS_TOKEN) instead.';
    }
    recordCallbackFailure(`Authorization was canceled or denied: ${desc}.${hint}`, 'WARN');
    throw withOrigin(
      Object.assign(
        new Error(`Authorization was canceled or denied by ${platform}: ${desc}.${hint}`),
        { status: 400 },
      ),
    );
  }

  const code = String(query.code || '').replace(/#_$/, '').trim();
  if (!code) {
    recordCallbackFailure(`${platform} did not return an authorization code.`, 'ERROR');
    throw withOrigin(Object.assign(new Error(`${platform} did not return an authorization code.`), { status: 400 }));
  }

  const channel = db
    .prepare('SELECT * FROM channels WHERE id = ? AND owner_uid = ?')
    .get(parsedState.channelId, parsedState.ownerUid) as { id: number; platform: string; name: string } | undefined;

  if (!channel || channel.platform !== platform) {
    recordCallbackFailure('Target channel profile no longer exists for this user.', 'ERROR');
    throw Object.assign(new Error('Target channel profile no longer exists for this user.'), { status: 404 });
  }

  const now = nowIso();

  try {
  if (platform === 'youtube') {
    const tokenRes = await fetchFn('https://oauth2.googleapis.com/token', {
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

    const chRes = await fetchFn('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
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
    return { channelId: channel.id, ownerUid: parsedState.ownerUid, accountLabel, platform: 'youtube', targetOrigin };
  }

  // Facebook Login for Business -> Linked Instagram Business Account flow
  const userFbRow = db
    .prepare('SELECT meta_fb_app_id FROM user_settings WHERE owner_uid = ?')
    .get(parsedState.ownerUid) as { meta_fb_app_id?: string } | undefined;
  const cleanMetaId = (userFbRow?.meta_fb_app_id || config.metaAppId || '').trim();
  const cleanMetaSecret = config.metaAppSecret.trim();

  if (parsedState.authMethod === 'facebook') {
    const fbTokenUrl = `https://graph.facebook.com/${config.metaApiVersion}/oauth/access_token?${new URLSearchParams({
      client_id: cleanMetaId,
      client_secret: cleanMetaSecret,
      redirect_uri: parsedState.redirectUri,
      code,
    }).toString()}`;
    const fbTokenRes = await fetchFn(fbTokenUrl);
    if (!fbTokenRes.ok) {
      const errBody = redactSecrets(await fbTokenRes.text().catch(() => ''));
      const secretHint = /client secret|app secret/i.test(errBody)
        ? ' Verify META_APP_ID and META_APP_SECRET in Secrets belong to the same Meta App.'
        : /redirect_uri/i.test(errBody)
          ? ` Verify Valid OAuth Redirect URIs includes ${parsedState.redirectUri}.`
          : '';
      throw Object.assign(
        new Error(`Facebook Graph token exchange failed (${fbTokenRes.status}): ${errBody.slice(0, 200)}${secretHint}`),
        { status: 400 },
      );
    }
    const fbShort = (await fbTokenRes.json()) as { access_token: string; expires_in?: number };
    const fbResult = await connectInstagramWithFacebookToken(db, {
      ownerUid: parsedState.ownerUid,
      channelId: channel.id,
      initialToken: fbShort.access_token,
      initialExpiresIn: fbShort.expires_in,
      cleanMetaId,
      cleanMetaSecret,
      fetchFn,
    });
    return { ...fbResult, targetOrigin };
  }

  // Instagram Login API flow
  const igCreds = resolveInstagramLoginCreds();
  const tokenRes = await fetchFn('https://api.instagram.com/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: igCreds.appId,
      client_secret: igCreds.appSecret,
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
    const llRes = await fetchFn(
      `https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(
        igCreds.appSecret,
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

  const profileRes = await fetchFn(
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
  return { channelId: channel.id, ownerUid: parsedState.ownerUid, accountLabel, platform: 'instagram', targetOrigin };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'OAuth callback failed';
    recordCallbackFailure(errMsg, 'ERROR');
    throw err instanceof Error ? withOrigin(err) : err;
  }
}

async function connectInstagramWithFacebookToken(
  db: Database.Database,
  input: {
    ownerUid: string;
    channelId: number;
    initialToken: string;
    initialExpiresIn?: number;
    cleanMetaId: string;
    cleanMetaSecret: string;
    fetchFn?: typeof fetch;
  },
): Promise<{ channelId: number; ownerUid: string; accountLabel: string; platform: string }> {
  const fetchFn = input.fetchFn || fetch;
  const now = nowIso();
  let fbUserToken = input.initialToken;
  let expiresIn = input.initialExpiresIn || 5184000;

  if (input.cleanMetaId && input.cleanMetaSecret) {
    try {
      const llRes = await fetchFn(
        `https://graph.facebook.com/${config.metaApiVersion}/oauth/access_token?${new URLSearchParams({
          grant_type: 'fb_exchange_token',
          client_id: input.cleanMetaId,
          client_secret: input.cleanMetaSecret,
          fb_exchange_token: input.initialToken,
        }).toString()}`,
      );
      if (llRes.ok) {
        const llJson = (await llRes.json()) as { access_token?: string; expires_in?: number };
        if (llJson.access_token) {
          fbUserToken = llJson.access_token;
          expiresIn = llJson.expires_in || 5184000;
        }
      }
    } catch {
      // keep initial token if long-lived exchange isn't enabled
    }
  }

  let igUserId = '';
  let igUsername = '';
  let linkedPageId = '';
  let linkedPageName = '';
  let linkedPageToken = '';
  let pagesErrMsg = '';
  let pagesCount = 0;

  // 1. Classic Facebook Pages -> linked Instagram Business Account
  const pagesRes = await fetchFn(
    `https://graph.facebook.com/${config.metaApiVersion}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&access_token=${encodeURIComponent(
      fbUserToken,
    )}`,
  );
  if (pagesRes.ok) {
    const pagesData = (await pagesRes.json()) as {
      data?: Array<{
        id: string;
        name?: string;
        access_token?: string;
        instagram_business_account?: { id: string; username?: string };
      }>;
    };
    pagesCount = (pagesData.data || []).length;
    const linkedPage = (pagesData.data || []).find((p) => p.instagram_business_account?.id);
    if (linkedPage?.instagram_business_account) {
      igUserId = linkedPage.instagram_business_account.id;
      igUsername = linkedPage.instagram_business_account.username || '';
      linkedPageId = linkedPage.id;
      linkedPageName = linkedPage.name || '';
      linkedPageToken = linkedPage.access_token || '';
    }
  } else {
    pagesErrMsg = redactSecrets(await pagesRes.text().catch(() => '')).slice(0, 160);
  }

  // 2. Fallback for Facebook Login for Business / System User tokens: inspect debug_token granular_scopes target_ids
  let debugScopes: string[] = [];
  if (!igUserId && input.cleanMetaId && input.cleanMetaSecret) {
    try {
      const dbgRes = await fetchFn(
        `https://graph.facebook.com/${config.metaApiVersion}/debug_token?input_token=${encodeURIComponent(
          fbUserToken,
        )}&access_token=${encodeURIComponent(`${input.cleanMetaId}|${input.cleanMetaSecret}`)}`,
      );
      if (dbgRes.ok) {
        const dbgData = (await dbgRes.json()) as {
          data?: {
            scopes?: string[];
            granular_scopes?: Array<{ scope?: string; target_ids?: string[] }>;
          };
        };
        if (Array.isArray(dbgData.data?.scopes)) {
          debugScopes = dbgData.data.scopes;
        }
        const candidateIds = Array.from(
          new Set(
            (dbgData.data?.granular_scopes || [])
              .filter((g) => /instagram|pages/i.test(String(g.scope || '')))
              .flatMap((g) => (Array.isArray(g.target_ids) ? g.target_ids : [])),
          ),
        );
        for (const targetId of candidateIds) {
          const nodeRes = await fetchFn(
            `https://graph.facebook.com/${config.metaApiVersion}/${encodeURIComponent(
              targetId,
            )}?fields=id,name,username,instagram_business_account{id,username}&access_token=${encodeURIComponent(
              fbUserToken,
            )}`,
          );
          if (!nodeRes.ok) continue;
          const nodeData = (await nodeRes.json()) as {
            id?: string;
            name?: string;
            username?: string;
            instagram_business_account?: { id: string; username?: string };
          };
          if (nodeData.instagram_business_account?.id) {
            igUserId = nodeData.instagram_business_account.id;
            igUsername = nodeData.instagram_business_account.username || '';
            linkedPageId = String(nodeData.id || targetId);
            linkedPageName = nodeData.name || '';
            break;
          }
          if (nodeData.username && nodeData.id) {
            igUserId = nodeData.id;
            igUsername = nodeData.username;
            break;
          }
        }
      }
    } catch {
      // continue to remaining fallbacks
    }
  }

  // 3. Fallback: Meta Business Portfolio (/me/businesses -> owned_instagram_accounts / owned_pages / client_instagram_accounts)
  if (!igUserId) {
    try {
      const bizRes = await fetchFn(
        `https://graph.facebook.com/${config.metaApiVersion}/me/businesses?fields=id,name&access_token=${encodeURIComponent(
          fbUserToken,
        )}`,
      );
      if (bizRes.ok) {
        const bizData = (await bizRes.json()) as { data?: Array<{ id: string; name?: string }> };
        for (const biz of bizData.data || []) {
          for (const edge of ['owned_instagram_accounts', 'client_instagram_accounts']) {
            const igListRes = await fetchFn(
              `https://graph.facebook.com/${config.metaApiVersion}/${encodeURIComponent(
                biz.id,
              )}/${edge}?fields=id,username&access_token=${encodeURIComponent(fbUserToken)}`,
            );
            if (!igListRes.ok) continue;
            const igListJson = (await igListRes.json()) as { data?: Array<{ id: string; username?: string }> };
            const foundIg = (igListJson.data || [])[0];
            if (foundIg?.id) {
              igUserId = foundIg.id;
              igUsername = foundIg.username || '';
              break;
            }
          }
          if (igUserId) break;
          const bizPagesRes = await fetchFn(
            `https://graph.facebook.com/${config.metaApiVersion}/${encodeURIComponent(
              biz.id,
            )}/owned_pages?fields=id,name,instagram_business_account{id,username}&access_token=${encodeURIComponent(
              fbUserToken,
            )}`,
          );
          if (bizPagesRes.ok) {
            const bizPagesJson = (await bizPagesRes.json()) as {
              data?: Array<{ id: string; name?: string; instagram_business_account?: { id: string; username?: string } }>;
            };
            const linked = (bizPagesJson.data || []).find((p) => p.instagram_business_account?.id);
            if (linked?.instagram_business_account) {
              igUserId = linked.instagram_business_account.id;
              igUsername = linked.instagram_business_account.username || '';
              linkedPageId = linked.id;
              linkedPageName = linked.name || '';
              break;
            }
          }
        }
      }
    } catch {
      // continue
    }
  }

  // 4. Fallback: assigned Instagram accounts or configured INSTAGRAM_ACCOUNT_ID
  if (!igUserId) {
    try {
      const assignedRes = await fetchFn(
        `https://graph.facebook.com/${config.metaApiVersion}/me/assigned_instagram_accounts?fields=id,username&access_token=${encodeURIComponent(
          fbUserToken,
        )}`,
      );
      if (assignedRes.ok) {
        const assignedJson = (await assignedRes.json()) as { data?: Array<{ id: string; username?: string }> };
        const firstIg = (assignedJson.data || [])[0];
        if (firstIg?.id) {
          igUserId = firstIg.id;
          igUsername = firstIg.username || '';
        }
      }
    } catch {
      // continue
    }
  }

  if (!igUserId && config.instagramAccountId.trim()) {
    try {
      const directRes = await fetchFn(
        `https://graph.facebook.com/${config.metaApiVersion}/${encodeURIComponent(
          config.instagramAccountId.trim(),
        )}?fields=id,username&access_token=${encodeURIComponent(fbUserToken)}`,
      );
      if (directRes.ok) {
        const directJson = (await directRes.json()) as { id?: string; username?: string };
        if (directJson.id) {
          igUserId = directJson.id;
          igUsername = directJson.username || '';
        }
      }
    } catch {
      // continue
    }
  }

  if (!igUserId) {
    let grantedList = debugScopes;
    if (!grantedList.length) {
      try {
        const permRes = await fetchFn(
          `https://graph.facebook.com/${config.metaApiVersion}/me/permissions?access_token=${encodeURIComponent(
            fbUserToken,
          )}`,
        );
        if (permRes.ok) {
          const permData = (await permRes.json()) as { data?: Array<{ permission: string; status: string }> };
          grantedList = (permData.data || [])
            .filter((p) => p.status === 'granted')
            .map((p) => p.permission);
        }
      } catch {
        // ignore diagnostic lookup error
      }
    }
    const diagParts = [
      `Pages returned: ${pagesCount}`,
      grantedList.length ? `Granted permissions: ${grantedList.join(', ')}` : '',
      pagesErrMsg ? `Meta API: ${pagesErrMsg}` : '',
    ].filter(Boolean);
    throw Object.assign(
      new Error(
        `No Instagram Professional account was returned by your Facebook Login (${diagParts.join(' | ')}). Ensure your Instagram Business/Creator account is linked to a Facebook Page, enable pages_show_list & business_management in your Facebook Login Configuration, and select the Page/IG asset in the login popup.`,
      ),
      { status: 400 },
    );
  }

  const accountLabel = igUsername ? `@${igUsername} (FB Page)` : `${linkedPageName || igUserId}`;
  const pageOrUserToken = fbUserToken || linkedPageToken || '';
  const grantedScopes = 'instagram_basic,instagram_content_publish,pages_show_list,instagram_manage_insights';
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  const encrypted = encryptJson({
    access_token: pageOrUserToken,
    expires_in: expiresIn,
    scope: grantedScopes,
    graph_host: 'graph.facebook.com',
    mode: 'facebook_oauth',
    page_id: linkedPageId || undefined,
    obtained_at: now,
  } satisfies StoredOAuthTokens);

  db.prepare(
    `INSERT INTO platform_accounts (owner_uid, channel_id, platform, connected, account_id, account_label, account_type, granted_scopes, token_ciphertext, expires_at, last_refreshed_at, last_error, updated_at)
     VALUES (?, ?, 'instagram', 1, ?, ?, 'FACEBOOK_GRAPH_IG', ?, ?, ?, ?, NULL, ?)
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
  ).run(input.ownerUid, input.channelId, igUserId, accountLabel, grantedScopes, encrypted, expiresAt, now, now);

  db.prepare('UPDATE channels SET external_id = ?, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
    igUserId,
    now,
    input.channelId,
    input.ownerUid,
  );
  addOwnerLog(db, input.ownerUid, 'oauth', `Instagram account "${accountLabel}" connected via Facebook Page Graph API.`, input.channelId);
  return { channelId: input.channelId, ownerUid: input.ownerUid, accountLabel, platform: 'instagram' };
}

export async function completeFacebookSdkInstagramOAuth(
  db: Database.Database,
  input: {
    ownerUid: string;
    channelId: number;
    code?: string;
    accessToken?: string;
    appId?: string;
  },
  fetchFn: typeof fetch = fetch,
): Promise<{ channelId: number; ownerUid: string; accountLabel: string; platform: string }> {
  const channel = db
    .prepare('SELECT id, platform FROM channels WHERE id = ? AND owner_uid = ?')
    .get(input.channelId, input.ownerUid) as { id: number; platform: string } | undefined;
  if (!channel || channel.platform !== 'instagram') {
    throw Object.assign(new Error('Select an Instagram channel profile that you own.'), { status: 404 });
  }

  const userFbRow = db
    .prepare('SELECT meta_fb_app_id FROM user_settings WHERE owner_uid = ?')
    .get(input.ownerUid) as { meta_fb_app_id?: string } | undefined;
  const cleanMetaId = (input.appId || userFbRow?.meta_fb_app_id || config.metaAppId || '').trim();
  const cleanMetaSecret = config.metaAppSecret.trim();

  const recordSdkFailure = (errMessage: string) => {
    const cleanMsg = redactSecrets(errMessage).slice(0, 500);
    addOwnerLog(db, input.ownerUid, 'oauth', `instagram Facebook SDK failed: ${cleanMsg}`, input.channelId, 'ERROR');
    try {
      db.prepare('UPDATE platform_accounts SET last_error = ?, updated_at = ? WHERE channel_id = ? AND owner_uid = ?').run(
        cleanMsg,
        nowIso(),
        input.channelId,
        input.ownerUid,
      );
    } catch {
      // ignore if account row missing
    }
  };

  try {
    let initialToken = (input.accessToken || '').trim();
    let initialExpiresIn: number | undefined;
    const cleanCode = (input.code || '').replace(/#_$/, '').trim();

    if (!initialToken) {
      if (!cleanCode) {
        throw Object.assign(new Error('Facebook SDK did not return an authorization code or access token.'), {
          status: 400,
        });
      }
      if (!cleanMetaId || !/^\d{6,30}$/.test(cleanMetaId)) {
        throw Object.assign(new Error('Facebook App ID is missing or invalid.'), { status: 422 });
      }
      if (!cleanMetaSecret) {
        throw Object.assign(
          new Error(
            `META_APP_SECRET is required on the server to exchange the Facebook Login authorization code. Set META_APP_SECRET in AI Studio Secrets for Meta App ID ${cleanMetaId}.`,
          ),
          { status: 503 },
        );
      }

      // Facebook JS SDK FB.login(response_type: 'code') uses xd_arbiter internally, so redirect_uri MUST be omitted here.
      const fbTokenUrl = `https://graph.facebook.com/${config.metaApiVersion}/oauth/access_token?${new URLSearchParams({
        client_id: cleanMetaId,
        client_secret: cleanMetaSecret,
        code: cleanCode,
      }).toString()}`;
      const fbTokenRes = await fetchFn(fbTokenUrl);
      if (!fbTokenRes.ok) {
        const errBody = redactSecrets(await fbTokenRes.text().catch(() => ''));
        const secretHint = /client secret|app secret/i.test(errBody)
          ? ' Verify META_APP_SECRET in AI Studio Secrets belongs to this Meta App ID.'
          : '';
        throw Object.assign(
          new Error(`Facebook SDK token exchange failed (${fbTokenRes.status}): ${errBody.slice(0, 200)}${secretHint}`),
          { status: 400 },
        );
      }
      const fbShort = (await fbTokenRes.json()) as { access_token: string; expires_in?: number };
      initialToken = fbShort.access_token;
      initialExpiresIn = fbShort.expires_in;
    }

    return await connectInstagramWithFacebookToken(db, {
      ownerUid: input.ownerUid,
      channelId: channel.id,
      initialToken,
      initialExpiresIn,
      cleanMetaId,
      cleanMetaSecret,
      fetchFn,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Facebook SDK login failed';
    recordSdkFailure(errMsg);
    throw err;
  }
}

export async function connectInstagramViaWebhook(
  db: Database.Database,
  ownerUid: string,
  channelId: number,
  rawWebhookUrl: string,
  customLabel?: string,
): Promise<{ connected: true; account_label: string; account_type: string }> {
  const channel = db
    .prepare('SELECT id, platform FROM channels WHERE id = ? AND owner_uid = ?')
    .get(channelId, ownerUid) as { id: number; platform: string } | undefined;
  if (!channel || channel.platform !== 'instagram') {
    throw Object.assign(new Error('Select an Instagram channel profile that you own.'), { status: 404 });
  }
  const parsed = assertSafeExternalHttpUrl(String(rawWebhookUrl || '').trim());
  if (parsed.protocol !== 'https:') {
    throw Object.assign(new Error('Instagram automation webhook URL must start with https://'), { status: 422 });
  }
  const now = nowIso();
  const cleanLabel = String(customLabel || '').trim().slice(0, 80);
  const accountLabel = cleanLabel || `Webhook Bridge (${parsed.hostname})`;
  const accountId = `webhook:${parsed.hostname}`;
  const encrypted = encryptJson({
    access_token: '',
    webhook_url: parsed.toString(),
    mode: 'webhook_bridge',
    scope: 'webhook_publish',
    obtained_at: now,
  } satisfies StoredOAuthTokens);

  db.prepare(
    `INSERT INTO platform_accounts (owner_uid, channel_id, platform, connected, account_id, account_label, account_type, granted_scopes, token_ciphertext, expires_at, last_refreshed_at, last_error, updated_at)
     VALUES (?, ?, 'instagram', 1, ?, ?, 'WEBHOOK_BRIDGE', 'webhook_publish', ?, NULL, ?, NULL, ?)
     ON CONFLICT(channel_id) DO UPDATE SET
       connected = 1,
       account_id = excluded.account_id,
       account_label = excluded.account_label,
       account_type = excluded.account_type,
       granted_scopes = excluded.granted_scopes,
       token_ciphertext = excluded.token_ciphertext,
       expires_at = NULL,
       last_refreshed_at = excluded.last_refreshed_at,
       last_error = NULL,
       updated_at = excluded.updated_at`,
  ).run(ownerUid, channel.id, accountId, accountLabel, encrypted, now, now);

  db.prepare('UPDATE channels SET external_id = ?, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
    accountId,
    now,
    channel.id,
    ownerUid,
  );
  addOwnerLog(db, ownerUid, 'oauth', `Instagram connected via Webhook Bridge (${parsed.hostname}).`, channel.id);
  return { connected: true, account_label: accountLabel, account_type: 'WEBHOOK_BRIDGE' };
}

export async function testInstagramWebhookConnection(
  db: Database.Database,
  ownerUid: string,
  channelId: number,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; message: string }> {
  const { accountType, webhookUrl } = await ensureValidAccessToken(db, ownerUid, channelId);
  if (accountType !== 'WEBHOOK_BRIDGE' || !webhookUrl) {
    throw Object.assign(new Error('This channel is not connected via Webhook Bridge.'), { status: 409 });
  }
  const res = await safeFetchExternalUrl(
    webhookUrl,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `ig-webhook-test-${channelId}-${Date.now()}`,
      },
      body: JSON.stringify({
        event: 'instagram.webhook.test',
        test: true,
        channel_id: channelId,
        content_id: 0,
        title: 'Sample AI Reel Connection Test',
        caption: 'Sample Instagram Reel caption for Make / Zapier / n8n field mapping #ai #reels',
        hashtags: ['#ai', '#reels'],
        video_url: 'https://example.com/sample-reel-9x16.mp4',
        share_to_feed: true,
        aspect_ratio: '9:16',
        timestamp: nowIso(),
      }),
    },
    { fetchFn, requireHttps: true, maxRedirects: 0, label: 'Instagram webhook URL' },
  );
  if (!res.ok) {
    const errText = redactSecrets(await res.text().catch(() => ''));
    throw Object.assign(new Error(`Webhook test returned HTTP ${res.status}: ${errText.slice(0, 160)}`), { status: 502 });
  }
  return {
    ok: true,
    status: res.status,
    message: `Webhook received sample payload (HTTP ${res.status}). You can now map video_url and caption in Make/Zapier/n8n.`,
  };
}

export async function connectInstagramWithServerToken(
  db: Database.Database,
  ownerUid: string,
  channelId: number,
  fetchFn: typeof fetch = fetch,
): Promise<{ connected: true; account_label: string; account_type: string }> {
  const channel = db
    .prepare('SELECT id, platform FROM channels WHERE id = ? AND owner_uid = ?')
    .get(channelId, ownerUid) as { id: number; platform: string } | undefined;
  if (!channel || channel.platform !== 'instagram') {
    throw Object.assign(new Error('Select an Instagram channel profile that you own.'), { status: 404 });
  }
  const token = (config.instagramAccessToken || '').trim();
  if (!token) {
    throw Object.assign(
      new Error('INSTAGRAM_ACCESS_TOKEN is not configured in server Secrets.'),
      { status: 503 },
    );
  }

  const now = nowIso();
  let igUserId = (config.instagramAccountId || '').trim();
  let accountLabel = igUserId || 'Instagram Direct Token';
  let accountType: 'BUSINESS' | 'MEDIA_CREATOR' | 'FACEBOOK_GRAPH_IG' = 'BUSINESS';
  let graphHost: 'graph.instagram.com' | 'graph.facebook.com' = 'graph.instagram.com';
  let grantedScopes = 'instagram_business_basic,instagram_business_content_publish';

  // 1. Try Instagram Graph API host (IG... tokens generated in Instagram Login setup)
  const igMeRes = await fetchFn(
    `https://graph.instagram.com/${config.metaApiVersion}/me?fields=user_id,username,account_type&access_token=${encodeURIComponent(
      token,
    )}`,
  );
  if (igMeRes.ok) {
    const me = (await igMeRes.json()) as { user_id?: string; id?: string; username?: string; account_type?: string };
    igUserId = String(me.user_id || me.id || igUserId || '');
    if (me.username) accountLabel = `@${me.username}`;
    if (me.account_type === 'MEDIA_CREATOR') accountType = 'MEDIA_CREATOR';
    graphHost = 'graph.instagram.com';
  } else {
    // 2. Try Facebook Graph API host (EAA... tokens from Graph API Explorer / System User)
    graphHost = 'graph.facebook.com';
    accountType = 'FACEBOOK_GRAPH_IG';
    grantedScopes = 'instagram_basic,instagram_content_publish,pages_show_list';
    if (igUserId) {
      const fbIgRes = await fetchFn(
        `https://graph.facebook.com/${config.metaApiVersion}/${encodeURIComponent(igUserId)}?fields=id,username&access_token=${encodeURIComponent(
          token,
        )}`,
      );
      if (!fbIgRes.ok) {
        throw Object.assign(new Error('Failed to verify INSTAGRAM_ACCESS_TOKEN against Meta Graph API.'), { status: 400 });
      }
      const igObj = (await fbIgRes.json()) as { id?: string; username?: string };
      igUserId = String(igObj.id || igUserId);
      accountLabel = igObj.username ? `@${igObj.username} (Direct Token)` : igUserId;
    } else {
      const pagesRes = await fetchFn(
        `https://graph.facebook.com/${config.metaApiVersion}/me/accounts?fields=id,name,instagram_business_account{id,username}&access_token=${encodeURIComponent(
          token,
        )}`,
      );
      if (!pagesRes.ok) {
        throw Object.assign(
          new Error('Failed to verify INSTAGRAM_ACCESS_TOKEN on Instagram Graph or Facebook Graph API.'),
          { status: 400 },
        );
      }
      const pagesData = (await pagesRes.json()) as {
        data?: Array<{ name?: string; instagram_business_account?: { id: string; username?: string } }>;
      };
      const linked = (pagesData.data || []).find((p) => p.instagram_business_account?.id);
      if (!linked?.instagram_business_account) {
        throw Object.assign(
          new Error('Token is valid on Facebook, but no Instagram Business account was found. Set INSTAGRAM_ACCOUNT_ID in Secrets or link an IG Professional account to your Page.'),
          { status: 400 },
        );
      }
      igUserId = linked.instagram_business_account.id;
      accountLabel = linked.instagram_business_account.username
        ? `@${linked.instagram_business_account.username} (Direct Token)`
        : igUserId;
    }
  }

  if (!igUserId) {
    throw Object.assign(new Error('Could not resolve Instagram account ID from INSTAGRAM_ACCESS_TOKEN.'), { status: 400 });
  }

  const encrypted = encryptJson({
    access_token: token,
    scope: grantedScopes,
    graph_host: graphHost,
    mode: 'server_token',
    obtained_at: now,
  } satisfies StoredOAuthTokens);

  db.prepare(
    `INSERT INTO platform_accounts (owner_uid, channel_id, platform, connected, account_id, account_label, account_type, granted_scopes, token_ciphertext, expires_at, last_refreshed_at, last_error, updated_at)
     VALUES (?, ?, 'instagram', 1, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)
     ON CONFLICT(channel_id) DO UPDATE SET
       connected = 1,
       account_id = excluded.account_id,
       account_label = excluded.account_label,
       account_type = excluded.account_type,
       granted_scopes = excluded.granted_scopes,
       token_ciphertext = excluded.token_ciphertext,
       expires_at = NULL,
       last_refreshed_at = excluded.last_refreshed_at,
       last_error = NULL,
       updated_at = excluded.updated_at`,
  ).run(ownerUid, channel.id, igUserId, accountLabel, accountType, grantedScopes, encrypted, now, now);

  db.prepare('UPDATE channels SET external_id = ?, updated_at = ? WHERE id = ? AND owner_uid = ?').run(
    igUserId,
    now,
    channel.id,
    ownerUid,
  );
  addOwnerLog(db, ownerUid, 'oauth', `Instagram connected via server token (${accountLabel}).`, channel.id);
  return { connected: true, account_label: accountLabel, account_type: accountType };
}

export async function ensureValidAccessToken(
  db: Database.Database,
  ownerUid: string,
  channelId: number,
): Promise<{
  accessToken: string;
  accountId: string;
  grantedScopes: string;
  accountType: string;
  graphHost: 'graph.instagram.com' | 'graph.facebook.com';
  webhookUrl?: string;
}> {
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

  const graphHost: 'graph.instagram.com' | 'graph.facebook.com' =
    tokens?.graph_host === 'graph.facebook.com' || row.account_type === 'FACEBOOK_GRAPH_IG'
      ? 'graph.facebook.com'
      : 'graph.instagram.com';

  if (row.account_type === 'WEBHOOK_BRIDGE' && tokens?.webhook_url) {
    return {
      accessToken: '',
      accountId: row.account_id,
      grantedScopes: row.granted_scopes,
      accountType: row.account_type,
      graphHost,
      webhookUrl: tokens.webhook_url,
    };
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
      graphHost,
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
      graphHost,
    };
  }

  if (row.platform === 'instagram' && graphHost === 'graph.instagram.com') {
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
      graphHost,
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
