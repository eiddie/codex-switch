import { parseAuthJson } from './auth.js';

export const DEFAULT_TOKEN_URL = 'https://auth.openai.com/oauth/token';

export function isAccessTokenExpiring(authObj, bufferSeconds = 60, nowMs = Date.now()) {
  try {
    const info = parseAuthJson(authObj);
    if (!info.hasAccessToken) return true;
    if (!info.accessTokenExp) return false;
    return info.accessTokenExp * 1000 - nowMs <= bufferSeconds * 1000;
  } catch {
    return false;
  }
}

export async function refreshAccountAuth(authObj, {
  fetchImpl = globalThis.fetch,
  tokenUrl = DEFAULT_TOKEN_URL,
  now = () => new Date(),
} = {}) {
  const tokens = authObj?.tokens;
  if (!tokens?.refresh_token) {
    throw new Error('No refresh_token available for this account.');
  }
  const info = parseAuthJson(authObj);

  const response = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      client_id: info.clientId,
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      scope: 'openid profile email',
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    const snippet = errText.slice(0, 180).replace(/\s+/g, ' ').trim();
    const err = new Error(`OAuth token refresh failed (HTTP ${response.status})${snippet ? `: ${snippet}` : ''}`);
    err.status = response.status;
    throw err;
  }

  const data = await response.json();
  if (!data?.access_token) {
    throw new Error('OAuth token refresh response missing access_token.');
  }

  return {
    ...authObj,
    tokens: {
      ...tokens,
      access_token: data.access_token,
      id_token: data.id_token || tokens.id_token,
      refresh_token: data.refresh_token || tokens.refresh_token,
    },
    last_refresh: now().toISOString(),
  };
}
