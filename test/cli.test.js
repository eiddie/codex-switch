import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProxyCodexArgs, cmdCheck, cmdRun, cmdUsage, cmdWarmup, formatDurationShort, isWindowIdle, warmupSingleAccount } from '../src/commands.js';
import { buildAuthorizeUrl, generatePkce, launchLoginBrowser, runIsolatedOAuthLogin } from '../src/oauth.js';
import { createStore } from '../src/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'cx.js');

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeAuth(email, accountId, secretToken) {
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: makeJwt({
        email,
        'https://api.openai.com/auth': {
          chatgpt_account_id: accountId,
          chatgpt_plan_type: 'plus',
        },
      }),
      access_token: secretToken,
      refresh_token: `refresh_${secretToken}`,
      account_id: accountId,
    },
    last_refresh: '2026-12-17T01:00:00.000Z',
  };
}

function runCli(args, codexHome) {
  return execFileSync(process.execPath, [BIN_PATH, ...args], {
    env: { ...process.env, CODEX_HOME: codexHome },
    encoding: 'utf8',
  });
}

test('CLI end-to-end workflow works and never prints secret tokens', () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-cli-test-'));
  try {
    const secretA = 'SUPER_SECRET_TOKEN_ALPHA_999';
    const secretB = 'SUPER_SECRET_TOKEN_BETA_888';

    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify(makeAuth('alpha@example.com', 'acct-alpha', secretA)));
    const saveA = runCli(['save', 'alpha'], codexHome);
    assert.match(saveA, /alpha/);
    assert.doesNotMatch(saveA, new RegExp(secretA));

    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify(makeAuth('beta@example.com', 'acct-beta', secretB)));
    const saveB = runCli(['save', 'beta'], codexHome);
    assert.match(saveB, /beta/);

    const listOut = runCli(['list'], codexHome);
    assert.match(listOut, /alpha@example\.com/);
    assert.match(listOut, /beta@example\.com/);
    assert.doesNotMatch(listOut, new RegExp(secretA));
    assert.doesNotMatch(listOut, new RegExp(secretB));

    const nextOut = runCli(['next'], codexHome);
    assert.match(nextOut, /alpha/);

    const currentOut = runCli(['current'], codexHome);
    assert.match(currentOut, /alpha@example\.com/);
    assert.doesNotMatch(currentOut, new RegExp(secretA));

    const helpOut = runCli(['--help'], codexHome);
    assert.match(helpOut, /cx run/);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('buildProxyCodexArgs routes inference through local proxy without overriding chatgpt_base_url', () => {
  const args = buildProxyCodexArgs('http://127.0.0.1:45678', ['exec', 'hello']);
  assert.equal(args.some((a) => a.includes('chatgpt_base_url')), false);
  assert.equal(args.includes('--disable'), true);
  assert.equal(args.includes('daemon_auto_start'), true);
  assert.equal(args.includes('model_provider=cx_proxy'), true);
  assert.equal(args.includes('model_providers.cx_proxy.base_url=http://127.0.0.1:45678/backend-api/codex'), true);
  assert.equal(args.includes('model_providers.cx_proxy.requires_openai_auth=true'), true);
  assert.equal(args.includes('model_providers.cx_proxy.supports_websockets=false'), true);
  assert.deepEqual(args.slice(-2), ['exec', 'hello']);
});

test('oauth PKCE and authorize URL include Codex CLI parameters and prompt=login', () => {
  const { verifier, challenge } = generatePkce();
  assert.ok(verifier.length >= 43);
  assert.ok(challenge.length >= 43);
  assert.notEqual(verifier, challenge);

  const url = new URL(buildAuthorizeUrl({ challenge, state: 'abc123' }));
  assert.equal(url.origin, 'https://auth.openai.com');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('prompt'), 'login');
  assert.equal(url.searchParams.get('codex_cli_simplified_flow'), 'true');
  assert.equal(url.searchParams.get('state'), 'abc123');
});

test('cmdCheck reports OK and REVOKED accounts accurately without leaking tokens', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-check-test-'));
  try {
    const store = createStore({ codexHome });
    const secretOk = 'SECRET_OK_TOKEN_123';
    const secretRevoked = 'SECRET_REVOKED_TOKEN_456';

    store.writeCurrentAuth(makeAuth('ok@example.com', 'acct-ok', secretOk));
    store.saveAccount('good');
    store.writeCurrentAuth(makeAuth('bad@example.com', 'acct-bad', secretRevoked));
    store.saveAccount('bad');

    let output = '';
    const fakeStdout = { write: (s) => { output += s; } };
    const fakeFetch = async (_url, opts) => {
      if (opts.headers.authorization === `Bearer ${secretOk}`) {
        return { status: 200 };
      }
      return { status: 401 };
    };

    const exitCode = await cmdCheck(store, { stdout: fakeStdout, fetchImpl: fakeFetch });
    assert.equal(exitCode, 1);
    assert.match(output, /good.*OK \(200\)/);
    assert.match(output, /bad.*REVOKED \(401\)/);
    assert.match(output, /cx use good/);
    assert.doesNotMatch(output, new RegExp(secretOk));
    assert.doesNotMatch(output, new RegExp(secretRevoked));
    assert.equal(store.isCoolingDown('bad'), true);
    assert.equal(store.isCoolingDown('good'), false);

    // If "bad" recovers later, REVOKED cooldown is cleared automatically
    await cmdCheck(store, { stdout: { write: () => {} }, fetchImpl: async () => ({ status: 200 }) });
    assert.equal(store.isCoolingDown('bad'), false);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('cmdUsage displays 5h/7d usage, reset countdown, and --json output without leaking tokens', async () => {
  assert.equal(formatDurationShort(45), '45s');
  assert.equal(formatDurationShort(180), '3m');
  assert.equal(formatDurationShort(17382), '4h49m');
  assert.equal(formatDurationShort(338440), '3d22h');

  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-usage-test-'));
  try {
    const store = createStore({ codexHome });
    const secretA = 'SECRET_USAGE_TOKEN_A';
    const secretB = 'SECRET_USAGE_TOKEN_B';
    const secretC = 'SECRET_USAGE_TOKEN_C';

    store.writeCurrentAuth(makeAuth('a@example.com', 'acct-a', secretA));
    store.saveAccount('a');
    store.writeCurrentAuth(makeAuth('b@example.com', 'acct-b', secretB));
    store.saveAccount('b');
    store.writeCurrentAuth(makeAuth('c@example.com', 'acct-c', secretC));
    store.saveAccount('c');
    store.switchToAccount('a');

    const nowDate = new Date('2026-12-17T06:00:00.000Z');
    const nowSec = Math.floor(nowDate.getTime() / 1000);

    const fakeFetch = async (_url, opts) => {
      if (opts.headers.authorization === `Bearer ${secretA}`) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: 'a@example.com',
            plan_type: 'team',
            rate_limit: {
              allowed: true,
              limit_reached: false,
              primary_window: { used_percent: 45, reset_after_seconds: 3600, reset_at: nowSec + 3600 },
              secondary_window: { used_percent: 50, reset_after_seconds: 172800, reset_at: nowSec + 172800 },
            },
          }),
        };
      }
      if (opts.headers.authorization === `Bearer ${secretB}`) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: 'b@example.com',
            plan_type: 'plus',
            rate_limit: {
              allowed: true,
              limit_reached: false,
              primary_window: { used_percent: 10, reset_after_seconds: 7200, reset_at: nowSec + 7200 },
              secondary_window: { used_percent: 20, reset_after_seconds: 259200, reset_at: nowSec + 259200 },
            },
          }),
        };
      }
      return { ok: false, status: 401 };
    };

    let out = '';
    await cmdUsage(store, [], { stdout: { write: (s) => { out += s; } }, fetchImpl: fakeFetch, nowDate });
    assert.match(out, /45% \(1h/);
    assert.match(out, /10% \(2h/);
    assert.match(out, /REVOKED/);
    assert.match(out, /cx use b/);
    assert.doesNotMatch(out, /SECRET_USAGE_TOKEN_/);

    let jsonOut = '';
    await cmdUsage(store, ['--json'], { stdout: { write: (s) => { jsonOut += s; } }, fetchImpl: fakeFetch, nowDate });
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].primaryWindow.used_percent, 45);
    assert.equal(parsed[2].status, 'revoked');
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('cmdWarmup skips active/limited/revoked accounts and only wakes idle 5h windows without mutating auth.json', async () => {
  assert.equal(isWindowIdle({ used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 18000 }), true);
  assert.equal(isWindowIdle({ used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 17800 }), false);
  assert.equal(isWindowIdle({ used_percent: 5, limit_window_seconds: 18000, reset_after_seconds: 18000 }), false);

  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-warmup-test-'));
  try {
    const store = createStore({ codexHome });
    const tokActive = 'SECRET_WARM_ACTIVE';
    const tokIdle = 'SECRET_WARM_IDLE';
    const tokLimit = 'SECRET_WARM_LIMIT';
    const tokRevoked = 'SECRET_WARM_REVOKED';

    store.writeCurrentAuth(makeAuth('active@example.com', 'acct-act', tokActive));
    store.saveAccount('active');
    store.writeCurrentAuth(makeAuth('idle@example.com', 'acct-idle', tokIdle));
    store.saveAccount('idle');
    store.writeCurrentAuth(makeAuth('limit@example.com', 'acct-lim', tokLimit));
    store.saveAccount('limit');
    store.writeCurrentAuth(makeAuth('rev@example.com', 'acct-rev', tokRevoked));
    store.saveAccount('rev');
    store.switchToAccount('active');

    const beforeAuthRaw = store.readCurrentAuthRaw();
    const warmedTokens = [];
    let idleWarmed = false;
    const nowDate = new Date('2026-12-18T01:00:00.000Z');
    const nowSec = Math.floor(nowDate.getTime() / 1000);

    const fakeFetch = async (url, opts) => {
      const auth = opts.headers.authorization;
      if (url.includes('/wham/usage')) {
        if (auth === `Bearer ${tokActive}`) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 17500, reset_at: nowSec + 17500 } },
            }),
          };
        }
        if (auth === `Bearer ${tokIdle}`) {
          const resetAfter = idleWarmed ? 17900 : 18000;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: resetAfter, reset_at: nowSec + resetAfter } },
            }),
          };
        }
        if (auth === `Bearer ${tokLimit}`) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              rate_limit: { allowed: false, limit_reached: true, primary_window: { used_percent: 100, limit_window_seconds: 18000, reset_after_seconds: 3600, reset_at: nowSec + 3600 } },
            }),
          };
        }
        return { ok: false, status: 401 };
      }

      if (url.includes('/codex/responses')) {
        warmedTokens.push(auth);
        if (auth === `Bearer ${tokIdle}`) idleWarmed = true;
        return {
          ok: true,
          status: 200,
          text: async () => 'event: response.completed\ndata: {}\n\n',
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    // Dry run should not hit /codex/responses
    let dryOut = '';
    await cmdWarmup(store, ['--dry-run'], { stdout: { write: (s) => { dryOut += s; } }, fetchImpl: fakeFetch, nowDate });
    assert.equal(warmedTokens.length, 0);
    assert.match(dryOut, /WOULD_WARM/);
    assert.match(dryOut, /0% \(未启动\)/);

    // Real warmup should only hit "idle"
    let out = '';
    const code = await cmdWarmup(store, [], { stdout: { write: (s) => { out += s; } }, fetchImpl: fakeFetch, nowDate });
    assert.equal(code, 0);
    assert.deepEqual(warmedTokens, [`Bearer ${tokIdle}`]);
    assert.match(out, /WARMED/);
    assert.match(out, /5h 窗口已启动/);
    assert.doesNotMatch(out, /SECRET_WARM_/);

    // Active auth.json on disk must remain untouched
    assert.equal(store.readCurrentAuthRaw(), beforeAuthRaw);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('launchLoginBrowser quotes URL verbatim on Windows to preserve & query params', () => {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { unref() {} };
  };
  const url = 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_123&state=xyz';
  launchLoginBrowser(url, { useDefaultBrowser: true, platform: 'win32', spawnImpl: fakeSpawn });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'cmd.exe');
  assert.deepEqual(calls[0].args, ['/d', '/c', 'start', '""', `"${url}"`]);
  assert.equal(calls[0].opts.windowsVerbatimArguments, true);
});

test('warmupSingleAccount syncs refreshed rotating token back to active auth.json', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-warmup-sync-'));
  try {
    const store = createStore({ codexHome });
    const expiredJwt = makeJwt({ sub: 'acct-a', email: 'a@example.com', exp: Math.floor(Date.now() / 1000) - 60 });
    const freshJwt = makeJwt({ sub: 'acct-a', email: 'a@example.com', exp: Math.floor(Date.now() / 1000) + 3600 });
    store.writeCurrentAuth(makeAuth('a@example.com', 'acct-a', expiredJwt));
    store.saveAccount('a');

    const fakeFetch = async (url) => {
      if (url.includes('/oauth/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: freshJwt, refresh_token: 'rt_rotated_warm' }) };
      }
      return { ok: true, status: 200, text: async () => '' };
    };

    const res = await warmupSingleAccount(store, 'a', { fetchImpl: fakeFetch });
    assert.equal(res.ok, true);
    assert.equal(store.readCurrentAuth().obj.tokens.refresh_token, 'rt_rotated_warm');
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('cmdRun pre-flight switches away from a revoked active account before spawning codex', async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-run-preflight-'));
  try {
    const store = createStore({ codexHome });
    store.writeCurrentAuth(makeAuth('bad@example.com', 'acct-bad', 'TOK_BAD'));
    store.saveAccount('bad');
    store.writeCurrentAuth(makeAuth('good@example.com', 'acct-good', 'TOK_GOOD'));
    store.saveAccount('good');
    store.switchToAccount('bad');

    let spawnedArgs = null;
    let activeWhenSpawned = null;
    const fakeSpawn = (args) => {
      spawnedArgs = args;
      activeWhenSpawned = store.readCurrentAuth().info.email;
      return {
        killed: false,
        kill() {},
        on(ev, cb) {
          if (ev === 'exit') setImmediate(() => cb(0));
        },
      };
    };
    const fakeStartProxy = async () => ({
      baseUrl: 'http://127.0.0.1:49999',
      getSwitchEvents: () => [],
      close: async () => {},
    });

    const code = await cmdRun(store, ['exec', 'hi'], {
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      fetchImpl: async () => ({ status: 401 }),
      spawnCodexImpl: fakeSpawn,
      startProxyImpl: fakeStartProxy,
    });

    assert.equal(code, 0);
    assert.equal(activeWhenSpawned, 'good@example.com');
    assert.equal(store.isCoolingDown('bad'), true);
    assert.deepEqual(spawnedArgs.slice(-2), ['exec', 'hi']);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('runIsolatedOAuthLogin resolves promptly despite lingering keep-alive and idle preconnect sockets', async () => {
  const idToken = makeJwt({
    email: 'fresh@example.com',
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-fresh', chatgpt_plan_type: 'plus' },
  });
  const idleSockets = [];
  const startedAt = Date.now();

  const authObj = await runIsolatedOAuthLogin({
    useDefaultBrowser: true,
    port: 0,
    timeoutMs: 3000,
    stdout: { write: () => {} },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        access_token: 'AT_FRESH',
        id_token: idToken,
        refresh_token: 'RT_FRESH',
      }),
    }),
    launchBrowser: (authorizeUrl) => {
      const parsed = new URL(authorizeUrl);
      const redirectUri = new URL(parsed.searchParams.get('redirect_uri'));
      const state = parsed.searchParams.get('state');
      const port = Number(redirectUri.port);

      // Simulate browser opening a speculative idle preconnect socket (never closed by client)
      const idle = net.createConnection({ host: '127.0.0.1', port });
      idle.on('error', () => {});
      idleSockets.push(idle);

      // Simulate browser sending callback with Connection: keep-alive
      const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 60_000 });
      const req = http.get(
        `http://127.0.0.1:${port}/auth/callback?code=test_code&state=${encodeURIComponent(state)}`,
        { agent, headers: { connection: 'keep-alive' } },
        (res) => {
          res.resume();
        }
      );
      req.on('error', () => {});
      return { mode: 'default', browserName: 'default browser', child: null, tmpDir: null };
    },
  });

  const elapsedMs = Date.now() - startedAt;
  for (const s of idleSockets) s.destroy();

  assert.equal(authObj.tokens.access_token, 'AT_FRESH');
  assert.equal(authObj.tokens.refresh_token, 'RT_FRESH');
  assert.equal(authObj.tokens.account_id, 'acct-fresh');
  assert.ok(elapsedMs < 1000, `Expected fast resolution, got ${elapsedMs}ms`);
});
