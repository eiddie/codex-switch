import crypto from 'node:crypto';

export const DEFAULT_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const ALIAS_PATTERN = /^[a-zA-Z0-9._-]+$/;
const RESERVED_ALIASES = new Set(['state', 'proxy', '.', '..']);

export function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4 !== 0) {
      base64 += '=';
    }
    const jsonText = Buffer.from(base64, 'base64').toString('utf8');
    return JSON.parse(jsonText);
  } catch {
    return null;
  }
}

export function parseAuthJson(rawOrObj) {
  const obj = typeof rawOrObj === 'string' ? JSON.parse(rawOrObj) : rawOrObj;
  if (!obj || typeof obj !== 'object') {
    throw new Error('Invalid auth.json format');
  }

  const tokens = obj.tokens && typeof obj.tokens === 'object' ? obj.tokens : null;
  const idClaims = tokens?.id_token ? decodeJwtPayload(tokens.id_token) : null;
  const accessClaims = tokens?.access_token ? decodeJwtPayload(tokens.access_token) : null;
  const openaiAuth = idClaims?.['https://api.openai.com/auth'] || accessClaims?.['https://api.openai.com/auth'] || null;

  const aud = idClaims?.aud ?? accessClaims?.aud;
  const clientId = Array.isArray(aud) ? aud[0] : (typeof aud === 'string' ? aud : DEFAULT_OAUTH_CLIENT_ID);

  const authMode = obj.auth_mode || (obj.OPENAI_API_KEY ? 'apikey' : 'unknown');
  const email = idClaims?.email || accessClaims?.email || null;
  const name = idClaims?.name || null;
  const accountId = tokens?.account_id || openaiAuth?.chatgpt_account_id || null;
  const plan = openaiAuth?.chatgpt_plan_type || (authMode === 'apikey' ? 'api-key' : null);
  const accessTokenExp = typeof accessClaims?.exp === 'number' ? accessClaims.exp : null;
  const apiKeyHash = typeof obj.OPENAI_API_KEY === 'string' && obj.OPENAI_API_KEY.length > 0
    ? crypto.createHash('sha256').update(obj.OPENAI_API_KEY).digest('hex').slice(0, 12)
    : null;

  return {
    authMode,
    email,
    name,
    plan,
    accountId,
    loginOwnerId: tokens?.login_owner_id || null,
    lastRefresh: obj.last_refresh || null,
    accessTokenExp,
    clientId: clientId || DEFAULT_OAUTH_CLIENT_ID,
    hasAccessToken: Boolean(tokens?.access_token),
    hasRefreshToken: Boolean(tokens?.refresh_token),
    hasApiKey: Boolean(apiKeyHash),
    apiKeyHash,
  };
}

export function isSameAccount(infoA, infoB) {
  if (!infoA || !infoB) return false;
  if (infoA.accountId && infoB.accountId) {
    if (infoA.accountId !== infoB.accountId) return false;
    if (infoA.email && infoB.email) {
      return infoA.email.toLowerCase() === infoB.email.toLowerCase();
    }
    return true;
  }
  if (infoA.email && infoB.email) {
    return infoA.email.toLowerCase() === infoB.email.toLowerCase();
  }
  if (infoA.apiKeyHash && infoB.apiKeyHash) {
    return infoA.apiKeyHash === infoB.apiKeyHash;
  }
  return false;
}

export function validateAlias(alias) {
  if (typeof alias !== 'string' || alias.trim().length === 0) {
    throw new Error('Account alias cannot be empty.');
  }
  const trimmed = alias.trim();
  if (trimmed.length > 64) {
    throw new Error('Account alias must be 64 characters or fewer.');
  }
  if (RESERVED_ALIASES.has(trimmed.toLowerCase())) {
    throw new Error(`Account alias "${trimmed}" is reserved.`);
  }
  if (!ALIAS_PATTERN.test(trimmed)) {
    throw new Error('Account alias may only contain letters, numbers, ".", "_", and "-".');
  }
  return trimmed;
}

export function deriveDefaultAlias(info, existingNames = []) {
  const existing = new Set(existingNames.map((n) => n.toLowerCase()));
  let base = 'account';
  if (info?.email) {
    base = info.email.split('@')[0].replace(/[^a-zA-Z0-9._-]/g, '-');
  } else if (info?.accountId) {
    base = `acct-${info.accountId.slice(0, 8)}`;
  } else if (info?.apiKeyHash) {
    base = `apikey-${info.apiKeyHash.slice(0, 6)}`;
  }

  base = base.replace(/^-+|-+$/g, '') || 'account';
  if (RESERVED_ALIASES.has(base.toLowerCase())) {
    base = `${base}-acct`;
  }
  base = base.slice(0, 50);

  if (!existing.has(base.toLowerCase())) {
    return base;
  }
  let idx = 2;
  while (existing.has(`${base}-${idx}`.toLowerCase())) {
    idx += 1;
  }
  return `${base}-${idx}`;
}

export function shortAccountId(accountId) {
  if (!accountId || typeof accountId !== 'string') return '-';
  if (accountId.length <= 12) return accountId;
  return `${accountId.slice(0, 6)}...${accountId.slice(-4)}`;
}
