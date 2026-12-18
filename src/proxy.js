import http from 'node:http';
import { isAccessTokenExpiring, refreshAccountAuth, DEFAULT_TOKEN_URL } from './refresh.js';

export const DEFAULT_UPSTREAM_ORIGIN = 'https://chatgpt.com';
export const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
export const REVOKED_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const QUOTA_ERROR_PATTERN = /usage_limit_reached|rate_limit_exceeded|insufficient_quota|usage_not_included|quota_exceeded|too_many_requests|billing_hard_limit_reached/i;
const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);
const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
]);

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function isQuotaHttpError(status, bodyText = '') {
  if (status === 429 || status === 402) return true;
  if (status === 403 && QUOTA_ERROR_PATTERN.test(bodyText)) return true;
  return false;
}

export function isQuotaSseChunk(chunkText = '') {
  if (!chunkText) return false;
  // Never fail over if actual output deltas or tool calls have already begun
  if (
    chunkText.includes('response.output_text.delta') ||
    chunkText.includes('response.function_call') ||
    chunkText.includes('response.output_item.added')
  ) {
    return false;
  }
  const looksLikeFailureEvent =
    chunkText.includes('"type":"error"') ||
    chunkText.includes('"type": "error"') ||
    chunkText.includes('"type":"response.failed"') ||
    chunkText.includes('"type": "response.failed"') ||
    chunkText.includes('event: error');

  return looksLikeFailureEvent && QUOTA_ERROR_PATTERN.test(chunkText);
}

export function extractCooldownMs(headers, bodyText = '', fallbackMs = DEFAULT_COOLDOWN_MS) {
  const getHeader = (name) => {
    if (!headers) return null;
    if (typeof headers.get === 'function') return headers.get(name);
    return headers[name] || headers[name.toLowerCase()] || null;
  };

  const codexReset = getHeader('x-codex-primary-reset-after-seconds') || getHeader('x-codex-secondary-reset-after-seconds');
  if (codexReset && !Number.isNaN(Number(codexReset)) && Number(codexReset) > 0) {
    return Math.max(5_000, Number(codexReset) * 1000);
  }

  const retryAfter = getHeader('retry-after');
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (!Number.isNaN(secs) && secs > 0) {
      return Math.max(5_000, secs * 1000);
    }
    const dateMs = Date.parse(retryAfter);
    if (!Number.isNaN(dateMs) && dateMs > Date.now()) {
      return Math.max(5_000, dateMs - Date.now());
    }
  }

  if (bodyText) {
    const match = bodyText.match(/"(?:resets_in_seconds|reset_after_seconds|retry_after_seconds)"\s*:\s*(\d+(?:\.\d+)?)/i);
    if (match) {
      const secs = Number(match[1]);
      if (!Number.isNaN(secs) && secs > 0) {
        return Math.max(5_000, secs * 1000);
      }
    }
  }

  return fallbackMs;
}

function buildForwardRequestHeaders(incomingHeaders, authObj) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(incomingHeaders || {})) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) continue;
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, String(value));
    }
  }

  if (authObj?.tokens?.access_token) {
    headers.set('authorization', `Bearer ${authObj.tokens.access_token}`);
    if (authObj.tokens.account_id) {
      headers.set('chatgpt-account-id', authObj.tokens.account_id);
    } else {
      headers.delete('chatgpt-account-id');
    }
  } else if (authObj?.OPENAI_API_KEY) {
    headers.set('authorization', `Bearer ${authObj.OPENAI_API_KEY}`);
    headers.delete('chatgpt-account-id');
  }

  return headers;
}

function filterResponseHeaders(upstreamHeaders) {
  const out = {};
  for (const [key, value] of upstreamHeaders.entries()) {
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

export async function startFailoverProxy({
  store,
  upstreamOrigin = DEFAULT_UPSTREAM_ORIGIN,
  tokenUrl = DEFAULT_TOKEN_URL,
  host = '127.0.0.1',
  port = 0,
  defaultCooldownMs = DEFAULT_COOLDOWN_MS,
  fetchImpl = globalThis.fetch,
  onSwitch = null,
  now = () => Date.now(),
} = {}) {
  const switchEvents = [];
  const inFlightRefreshes = new Map();

  function pickInitialAccount() {
    const state = store.loadState();
    if (state.order.length === 0) return null;
    const nowMs = now();
    if (state.active && !store.isCoolingDown(state.active, state, nowMs)) {
      return state.active;
    }
    const next = store.getNextHealthyAccount(state.active, {
      nowMs,
      allowCooledFallback: true,
    });
    return next ? next.alias : null;
  }

  function recordFailover(fromAlias, toAlias, reason, cooldownUntilIso) {
    const event = {
      timestamp: new Date(now()).toISOString(),
      from: fromAlias,
      to: toAlias,
      reason,
      cooldownUntil: cooldownUntilIso,
    };
    switchEvents.push(event);
    store.appendProxyLog(`Failover: ${fromAlias} -> ${toAlias} (${reason}; cooldown until ${cooldownUntilIso})`);
    if (typeof onSwitch === 'function') {
      onSwitch(event);
    }
  }

  function markRefreshFailure(alias, err) {
    const isRevoked = err?.status === 401 || err?.status === 400;
    const cooldownMs = isRevoked ? REVOKED_COOLDOWN_MS : 5 * 60 * 1000;
    const untilIso = new Date(now() + cooldownMs).toISOString();
    const reason = isRevoked
      ? `REVOKED (401) — run "cx relogin ${alias}"`
      : `token refresh failed: ${err?.message || 'unknown'}`;
    store.markCooldown(alias, untilIso, reason);
    return { untilIso, reason };
  }

  async function refreshAccountSerialized(alias, staleAuthObj) {
    const existing = inFlightRefreshes.get(alias);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const latest = store.readAccount(alias)?.obj;
      const latestTokens = latest?.tokens;
      const staleTokens = staleAuthObj?.tokens;
      if (
        latestTokens?.access_token &&
        (latestTokens.access_token !== staleTokens?.access_token ||
          latestTokens.refresh_token !== staleTokens?.refresh_token)
      ) {
        return latest;
      }

      const refreshed = await refreshAccountAuth(latest || staleAuthObj, {
        fetchImpl,
        tokenUrl,
        now: () => new Date(now()),
      });
      store.updateAccountTokens(alias, refreshed, { syncIfActive: true });
      return refreshed;
    })();

    inFlightRefreshes.set(alias, promise);
    try {
      return await promise;
    } finally {
      if (inFlightRefreshes.get(alias) === promise) {
        inFlightRefreshes.delete(alias);
      }
    }
  }

  async function ensureFreshAuth(alias, acct) {
    if (!acct?.obj?.tokens?.access_token) return acct.obj;
    if (!acct.obj.tokens.refresh_token) return acct.obj;
    if (!isAccessTokenExpiring(acct.obj, 60, now())) return acct.obj;

    store.appendProxyLog(`Refreshing expiring access_token for "${alias}"`);
    return refreshAccountSerialized(alias, acct.obj);
  }

  async function handleRequest(req, res) {
    const reqUrl = req.url || '/';

    if (req.method === 'GET' && reqUrl === '/__cx/status') {
      const state = store.loadState();
      const body = JSON.stringify({
        active: state.active,
        accountsCount: state.order.length,
        cooldowns: state.cooldowns,
        switches: switchEvents,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }

    const bodyBuffer = await readRequestBody(req);
    const targetUrl = new URL(reqUrl, upstreamOrigin).toString();
    const hasBody = bodyBuffer.length > 0 && req.method !== 'GET' && req.method !== 'HEAD';

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    req.on('close', onClose);

    try {
      let currentAlias = pickInitialAccount();

      // No saved accounts: transparent pass-through
      if (!currentAlias) {
        const headers = buildForwardRequestHeaders(req.headers, null);
        const upstreamRes = await fetchImpl(targetUrl, {
          method: req.method,
          headers,
          body: hasBody ? bodyBuffer : undefined,
          signal: abortController.signal,
        });
        res.writeHead(upstreamRes.status, filterResponseHeaders(upstreamRes.headers));
        if (upstreamRes.body) {
          for await (const chunk of upstreamRes.body) {
            res.write(chunk);
          }
        }
        res.end();
        return;
      }

      const tried = new Set();
      let lastFailedResponse = null;

      while (currentAlias) {
        tried.add(currentAlias);
        const acct = store.readAccount(currentAlias);
        if (!acct) {
          const next = store.getNextHealthyAccount(currentAlias, {
            exclude: tried,
            nowMs: now(),
            allowCooledFallback: false,
          });
          currentAlias = next ? next.alias : null;
          continue;
        }

        let authObj = acct.obj;
        try {
          authObj = await ensureFreshAuth(currentAlias, acct);
        } catch (err) {
          const { untilIso, reason } = markRefreshFailure(currentAlias, err);
          store.appendProxyLog(`Token refresh failed for "${currentAlias}": ${err.message}`);
          const next = store.getNextHealthyAccount(currentAlias, {
            exclude: tried,
            nowMs: now(),
            allowCooledFallback: false,
          });
          if (next) {
            store.switchToAccount(next.alias, { syncBeforeSwitch: false });
            recordFailover(currentAlias, next.alias, reason, untilIso);
            currentAlias = next.alias;
            continue;
          }
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `cx proxy: token refresh failed for all accounts (${err.message})` } }));
          return;
        }

        let retriedUnauthorized = false;

        // Inner retry loop: at most 1 retry on HTTP 401 after refreshing token
        while (true) {
          const headers = buildForwardRequestHeaders(req.headers, authObj);
          const upstreamRes = await fetchImpl(targetUrl, {
            method: req.method,
            headers,
            body: hasBody ? bodyBuffer : undefined,
            signal: abortController.signal,
          });

          // Handle 401 Unauthorized -> attempt single OAuth refresh
          if (upstreamRes.status === 401 && !retriedUnauthorized && authObj?.tokens?.refresh_token) {
            retriedUnauthorized = true;
            await upstreamRes.arrayBuffer().catch(() => {});
            try {
              store.appendProxyLog(`Received HTTP 401 for "${currentAlias}", attempting OAuth refresh`);
              authObj = await refreshAccountSerialized(currentAlias, authObj);
              continue;
            } catch (refreshErr) {
              const { untilIso, reason } = markRefreshFailure(currentAlias, refreshErr);
              store.appendProxyLog(`HTTP 401 refresh failed for "${currentAlias}": ${refreshErr.message}`);
              const next = store.getNextHealthyAccount(currentAlias, {
                exclude: tried,
                nowMs: now(),
                allowCooledFallback: false,
              });
              if (next) {
                store.switchToAccount(next.alias, { syncBeforeSwitch: false });
                recordFailover(currentAlias, next.alias, reason, untilIso);
                currentAlias = next.alias;
                break;
              }
              res.writeHead(401, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: { message: 'cx proxy: all accounts returned 401 Unauthorized' } }));
              return;
            }
          }

          // Handle non-2xx quota / rate-limit responses
          if (!upstreamRes.ok) {
            const errBuffer = Buffer.from(await upstreamRes.arrayBuffer());
            const errText = errBuffer.toString('utf8');
            const isQuota = isQuotaHttpError(upstreamRes.status, errText);
            const isUnauth = upstreamRes.status === 401;

            if (isQuota || isUnauth) {
              const cooldownMs = isQuota
                ? extractCooldownMs(upstreamRes.headers, errText, defaultCooldownMs)
                : 5 * 60 * 1000;
              const untilIso = new Date(now() + cooldownMs).toISOString();
              const reason = isQuota ? `HTTP ${upstreamRes.status} quota/rate-limit` : `HTTP 401 unauthorized`;
              store.markCooldown(currentAlias, untilIso, reason);

              lastFailedResponse = {
                status: upstreamRes.status,
                headers: filterResponseHeaders(upstreamRes.headers),
                body: errBuffer,
              };

              const next = store.getNextHealthyAccount(currentAlias, {
                exclude: tried,
                nowMs: now(),
                allowCooledFallback: false,
              });

              if (next) {
                store.switchToAccount(next.alias, { syncBeforeSwitch: false });
                recordFailover(currentAlias, next.alias, reason, untilIso);
                currentAlias = next.alias;
                break;
              }

              // All accounts exhausted -> pass through last upstream error
              store.appendProxyLog(`All accounts exhausted on "${reqUrl}" (last: ${currentAlias}, ${reason})`);
              res.writeHead(lastFailedResponse.status, lastFailedResponse.headers);
              res.end(lastFailedResponse.body);
              return;
            }

            // Regular non-quota error (e.g. 400, 404, 500) -> pass straight through
            res.writeHead(upstreamRes.status, filterResponseHeaders(upstreamRes.headers));
            res.end(errBuffer);
            return;
          }

          // Handle 200 OK SSE stream: inspect first chunk before committing headers
          const contentType = upstreamRes.headers.get('content-type') || '';
          if (contentType.includes('text/event-stream') && upstreamRes.body) {
            const reader = upstreamRes.body.getReader();
            const first = await reader.read();

            if (!first.done && first.value) {
              const firstText = Buffer.from(first.value).toString('utf8');
              if (isQuotaSseChunk(firstText)) {
                await reader.cancel().catch(() => {});
                const cooldownMs = extractCooldownMs(upstreamRes.headers, firstText, defaultCooldownMs);
                const untilIso = new Date(now() + cooldownMs).toISOString();
                const reason = 'SSE quota/rate-limit error';
                store.markCooldown(currentAlias, untilIso, reason);

                const next = store.getNextHealthyAccount(currentAlias, {
                  exclude: tried,
                  nowMs: now(),
                  allowCooledFallback: false,
                });

                if (next) {
                  store.switchToAccount(next.alias, { syncBeforeSwitch: false });
                  recordFailover(currentAlias, next.alias, reason, untilIso);
                  currentAlias = next.alias;
                  break;
                }

                // All accounts exhausted -> emit the SSE error chunk as-is
                res.writeHead(upstreamRes.status, filterResponseHeaders(upstreamRes.headers));
                res.write(Buffer.from(first.value));
                res.end();
                return;
              }
            }

            // Healthy SSE stream -> stream first chunk + rest directly
            res.writeHead(upstreamRes.status, filterResponseHeaders(upstreamRes.headers));
            if (!first.done && first.value) {
              res.write(Buffer.from(first.value));
            }
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) res.write(Buffer.from(value));
              }
            } finally {
              reader.releaseLock();
            }
            res.end();
            return;
          }

          // Normal 200 OK non-SSE response -> stream through
          res.writeHead(upstreamRes.status, filterResponseHeaders(upstreamRes.headers));
          if (upstreamRes.body) {
            for await (const chunk of upstreamRes.body) {
              res.write(chunk);
            }
          }
          res.end();
          return;
        }
      }

      if (lastFailedResponse) {
        res.writeHead(lastFailedResponse.status, lastFailedResponse.headers);
        res.end(lastFailedResponse.body);
      } else {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'cx proxy: no available accounts' } }));
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        return;
      }
      store.appendProxyLog(`Proxy request error on ${reqUrl}: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `cx proxy upstream error: ${err.message}` } }));
      } else {
        res.end();
      }
    } finally {
      req.off('close', onClose);
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `cx proxy internal error: ${err.message}` } }));
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    baseUrl,
    getSwitchEvents: () => [...switchEvents],
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
