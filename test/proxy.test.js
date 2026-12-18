import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { startFailoverProxy } from '../src/proxy.js';

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeAuth({ email, accountId, tag, expOffsetSec = 3600, refreshToken = `rt_${accountId}` }) {
  const accessToken = makeJwt({
    sub: accountId,
    email,
    exp: Math.floor(Date.now() / 1000) + expOffsetSec,
    tag,
  });
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: makeJwt({
        email,
        aud: 'app_test_client',
        'https://api.openai.com/auth': {
          chatgpt_account_id: accountId,
          chatgpt_plan_type: 'plus',
        },
      }),
      access_token: accessToken,
      refresh_token: refreshToken,
      account_id: accountId,
    },
    last_refresh: '2026-12-17T01:00:00.000Z',
  };
}

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test('seamlessly fails over mid-task when account A hits HTTP 429 and replays exact request on account B', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-proxy-429-'));
  const receivedRequests = [];

  const upstream = await startMockServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const acctHeader = req.headers['chatgpt-account-id'];
      receivedRequests.push({ url: req.url, acctHeader, auth: req.headers.authorization, body });

      if (acctHeader === 'acct-a') {
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': '120',
        });
        res.end(JSON.stringify({ error: { code: 'usage_limit_reached', message: 'You hit your limit' } }));
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello from B"}\n\n');
      res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
    });
  });

  const store = createStore({ codexHome });
  store.writeCurrentAuth(makeAuth({ email: 'a@example.com', accountId: 'acct-a', tag: 'A' }));
  store.saveAccount('a');
  store.writeCurrentAuth(makeAuth({ email: 'b@example.com', accountId: 'acct-b', tag: 'B' }));
  store.saveAccount('b');
  store.switchToAccount('a');

  const proxy = await startFailoverProxy({ store, upstreamOrigin: upstream.origin });

  try {
    const payload = JSON.stringify({ model: 'gpt-6.3-astra', input: [{ role: 'user', content: 'continue task' }] });
    const resp = await fetch(`${proxy.baseUrl}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });

    assert.equal(resp.status, 200);
    const sseBody = await resp.text();
    assert.match(sseBody, /hello from B/);

    // Upstream saw account A first, then exact same body replayed on account B
    assert.equal(receivedRequests.length, 2);
    assert.equal(receivedRequests[0].acctHeader, 'acct-a');
    assert.equal(receivedRequests[1].acctHeader, 'acct-b');
    assert.equal(receivedRequests[1].body, payload);

    // Active auth.json synced to B, A marked in cooldown
    assert.equal(store.readCurrentAuth().info.accountId, 'acct-b');
    assert.equal(store.isCoolingDown('a'), true);
    assert.equal(proxy.getSwitchEvents().length, 1);
    assert.equal(proxy.getSwitchEvents()[0].from, 'a');
    assert.equal(proxy.getSwitchEvents()[0].to, 'b');

    // Status endpoint reports switch without leaking tokens
    const statusRes = await fetch(`${proxy.baseUrl}/__cx/status`);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.active, 'b');
    assert.equal(statusJson.switches.length, 1);
  } finally {
    await proxy.close();
    await upstream.close();
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('seamlessly fails over when upstream sends HTTP 200 SSE with first-chunk quota error', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-proxy-sse-'));

  const upstream = await startMockServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.headers['chatgpt-account-id'] === 'acct-a') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('event: error\ndata: {"type":"error","error":{"code":"rate_limit_exceeded"}}\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"recovered"}\n\n');
    });
  });

  const store = createStore({ codexHome });
  store.writeCurrentAuth(makeAuth({ email: 'a@example.com', accountId: 'acct-a', tag: 'A' }));
  store.saveAccount('a');
  store.writeCurrentAuth(makeAuth({ email: 'b@example.com', accountId: 'acct-b', tag: 'B' }));
  store.saveAccount('b');
  store.switchToAccount('a');

  const proxy = await startFailoverProxy({ store, upstreamOrigin: upstream.origin });

  try {
    const resp = await fetch(`${proxy.baseUrl}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'hi' }),
    });
    assert.equal(resp.status, 200);
    const text = await resp.text();
    assert.match(text, /recovered/);
    assert.equal(store.readCurrentAuth().info.accountId, 'acct-b');
  } finally {
    await proxy.close();
    await upstream.close();
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('auto-refreshes expiring access_token before forwarding request', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-proxy-refresh-'));
  let refreshedCalls = 0;
  let seenAuthHeader = null;

  const freshToken = makeJwt({
    sub: 'acct-a',
    email: 'a@example.com',
    exp: Math.floor(Date.now() / 1000) + 7200,
    tag: 'FRESH',
  });

  const mockServer = await startMockServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/oauth/token') {
        refreshedCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          access_token: freshToken,
          refresh_token: 'rt_rotated',
        }));
        return;
      }
      seenAuthHeader = req.headers.authorization;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  const store = createStore({ codexHome });
  // Account A has expired access_token (expOffsetSec: -120)
  store.writeCurrentAuth(makeAuth({ email: 'a@example.com', accountId: 'acct-a', tag: 'EXPIRED', expOffsetSec: -120 }));
  store.saveAccount('a');

  const proxy = await startFailoverProxy({
    store,
    upstreamOrigin: mockServer.origin,
    tokenUrl: `${mockServer.origin}/oauth/token`,
  });

  try {
    const resp = await fetch(`${proxy.baseUrl}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'ping' }),
    });
    assert.equal(resp.status, 200);
    assert.equal(refreshedCalls, 1);
    assert.equal(seenAuthHeader, `Bearer ${freshToken}`);
    assert.equal(store.readAccount('a').obj.tokens.refresh_token, 'rt_rotated');
  } finally {
    await proxy.close();
    await mockServer.close();
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('passes through last 429 cleanly when all accounts are exhausted', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-proxy-exhausted-'));

  const upstream = await startMockServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'usage_limit_reached' } }));
    });
  });

  const store = createStore({ codexHome });
  store.writeCurrentAuth(makeAuth({ email: 'a@example.com', accountId: 'acct-a', tag: 'A' }));
  store.saveAccount('a');
  store.writeCurrentAuth(makeAuth({ email: 'b@example.com', accountId: 'acct-b', tag: 'B' }));
  store.saveAccount('b');
  store.switchToAccount('a');

  const proxy = await startFailoverProxy({ store, upstreamOrigin: upstream.origin });

  try {
    const resp = await fetch(`${proxy.baseUrl}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'hi' }),
    });
    assert.equal(resp.status, 429);
    const body = await resp.text();
    assert.match(body, /usage_limit_reached/);
  } finally {
    await proxy.close();
    await upstream.close();
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('deduplicates concurrent OAuth refreshes for the same expiring account', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-proxy-dedup-'));
  let refreshCalls = 0;

  const freshToken = makeJwt({
    sub: 'acct-a',
    email: 'a@example.com',
    exp: Math.floor(Date.now() / 1000) + 7200,
    tag: 'FRESH',
  });

  const mockServer = await startMockServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/oauth/token') {
        refreshCalls += 1;
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ access_token: freshToken, refresh_token: 'rt_once' }));
        }, 60);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  const store = createStore({ codexHome });
  store.writeCurrentAuth(makeAuth({ email: 'a@example.com', accountId: 'acct-a', tag: 'OLD', expOffsetSec: -60 }));
  store.saveAccount('a');

  const proxy = await startFailoverProxy({
    store,
    upstreamOrigin: mockServer.origin,
    tokenUrl: `${mockServer.origin}/oauth/token`,
  });

  try {
    const [r1, r2, r3] = await Promise.all([
      fetch(`${proxy.baseUrl}/backend-api/codex/responses`, { method: 'POST', body: '{}' }),
      fetch(`${proxy.baseUrl}/backend-api/codex/responses`, { method: 'POST', body: '{}' }),
      fetch(`${proxy.baseUrl}/backend-api/codex/responses`, { method: 'POST', body: '{}' }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.equal(refreshCalls, 1);
  } finally {
    await proxy.close();
    await mockServer.close();
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('marks account revoked and fails over when ensureFreshAuth gets HTTP 401', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-proxy-revoked-'));

  const mockServer = await startMockServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/oauth/token') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ acct: req.headers['chatgpt-account-id'] }));
    });
  });

  const store = createStore({ codexHome });
  store.writeCurrentAuth(makeAuth({ email: 'a@example.com', accountId: 'acct-a', tag: 'EXP', expOffsetSec: -60 }));
  store.saveAccount('a');
  store.writeCurrentAuth(makeAuth({ email: 'b@example.com', accountId: 'acct-b', tag: 'OK', expOffsetSec: 3600 }));
  store.saveAccount('b');
  store.switchToAccount('a');

  const proxy = await startFailoverProxy({
    store,
    upstreamOrigin: mockServer.origin,
    tokenUrl: `${mockServer.origin}/oauth/token`,
  });

  try {
    const resp = await fetch(`${proxy.baseUrl}/backend-api/codex/responses`, { method: 'POST', body: '{}' });
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.acct, 'acct-b');

    const state = store.loadState();
    assert.equal(state.active, 'b');
    assert.match(state.cooldowns.a.reason, /REVOKED/);
  } finally {
    await proxy.close();
    await mockServer.close();
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});
