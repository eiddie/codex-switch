import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { parseAuthJson, validateAlias } from '../src/auth.js';

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeAuth({
  email,
  accountId,
  plan = 'plus',
  accessToken = `at_${accountId}`,
  refreshToken = `rt_${accountId}`,
  exp = Math.floor(Date.now() / 1000) + 3600,
  lastRefresh = '2026-12-17T01:00:00.000Z',
}) {
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: makeJwt({
        email,
        aud: 'app_test_client',
        'https://api.openai.com/auth': {
          chatgpt_account_id: accountId,
          chatgpt_plan_type: plan,
        },
      }),
      access_token: makeJwt({
        sub: accountId,
        email,
        exp,
        tag: accessToken,
      }),
      refresh_token: refreshToken,
      account_id: accountId,
    },
    last_refresh: lastRefresh,
  };
}

function makeTempCodexHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cx-store-test-'));
}

test('parseAuthJson extracts email, plan, accountId, clientId, and exp', () => {
  const auth = makeAuth({ email: 'alice@example.com', accountId: 'acct-111', plan: 'pro' });
  const info = parseAuthJson(auth);
  assert.equal(info.email, 'alice@example.com');
  assert.equal(info.plan, 'pro');
  assert.equal(info.accountId, 'acct-111');
  assert.equal(info.clientId, 'app_test_client');
  assert.equal(info.hasRefreshToken, true);
  assert.equal(typeof info.accessTokenExp, 'number');
});

test('validateAlias rejects path traversal and reserved names', () => {
  assert.equal(validateAlias('work-1_main.acct'), 'work-1_main.acct');
  assert.throws(() => validateAlias('../evil'));
  assert.throws(() => validateAlias('state'));
  assert.throws(() => validateAlias('a/b'));
  assert.throws(() => validateAlias(''));
});

test('save, switch, rotate, rename, and remove accounts work cleanly', () => {
  const codexHome = makeTempCodexHome();
  try {
    const store = createStore({ codexHome });

    const authA = makeAuth({ email: 'alice@example.com', accountId: 'acct-a', plan: 'plus' });
    const authB = makeAuth({ email: 'bob@example.com', accountId: 'acct-b', plan: 'pro' });

    store.writeCurrentAuth(authA);
    store.saveAccount('alice');

    store.writeCurrentAuth(authB);
    store.saveAccount('bob');

    let list = store.listAccounts();
    assert.equal(list.accounts.length, 2);
    assert.equal(list.accounts.find((a) => a.alias === 'bob').active, true);

    // Switch back to alice
    store.switchToAccount('alice');
    assert.equal(store.readCurrentAuth().info.email, 'alice@example.com');

    // Rotate next -> bob
    const rot = store.rotateAccount(1);
    assert.equal(rot.alias, 'bob');
    assert.equal(store.readCurrentAuth().info.email, 'bob@example.com');

    // Rename bob -> work
    store.renameAccount('bob', 'work');
    list = store.listAccounts();
    assert.equal(list.accounts.some((a) => a.alias === 'work' && a.active), true);

    // Remove alice
    store.removeAccount('alice');
    assert.equal(store.listAccounts().accounts.length, 1);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('switching away automatically syncs refreshed tokens back to saved profile', () => {
  const codexHome = makeTempCodexHome();
  try {
    const store = createStore({ codexHome });
    const authA = makeAuth({ email: 'a@example.com', accountId: 'acct-a', refreshToken: 'rt_old' });
    const authB = makeAuth({ email: 'b@example.com', accountId: 'acct-b', refreshToken: 'rt_b' });

    store.writeCurrentAuth(authA);
    store.saveAccount('a');
    store.writeCurrentAuth(authB);
    store.saveAccount('b');

    store.switchToAccount('a');
    // Simulate Codex refreshing ~/.codex/auth.json in-place while using account "a"
    const refreshedA = makeAuth({
      email: 'a@example.com',
      accountId: 'acct-a',
      refreshToken: 'rt_refreshed_by_codex',
      lastRefresh: '2026-12-17T03:00:00.000Z',
    });
    store.writeCurrentAuth(refreshedA);

    // Switch to "b" -> should sync refreshed "a" back to accounts/a.json first
    store.switchToAccount('b');
    const savedA = store.readAccount('a');
    assert.equal(savedA.obj.tokens.refresh_token, 'rt_refreshed_by_codex');
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('switching away from an unsaved login auto-backs it up so nothing is lost', () => {
  const codexHome = makeTempCodexHome();
  try {
    const store = createStore({ codexHome });
    const authA = makeAuth({ email: 'a@example.com', accountId: 'acct-a' });
    const authUnsaved = makeAuth({ email: 'charlie@example.com', accountId: 'acct-c' });

    store.writeCurrentAuth(authA);
    store.saveAccount('a');

    // User manually ran codex login as charlie without running cx save
    store.writeCurrentAuth(authUnsaved);
    const res = store.switchToAccount('a');
    assert.equal(res.syncResult.created, true);
    assert.equal(res.syncResult.alias, 'charlie');
    assert.equal(store.readAccount('charlie').info.email, 'charlie@example.com');
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('rotateAccount skips accounts currently in cooldown', () => {
  const codexHome = makeTempCodexHome();
  try {
    const store = createStore({ codexHome });
    for (const name of ['a', 'b', 'c']) {
      store.writeCurrentAuth(makeAuth({ email: `${name}@example.com`, accountId: `acct-${name}` }));
      store.saveAccount(name);
    }
    store.switchToAccount('a');
    const future = new Date(Date.now() + 600_000).toISOString();
    store.markCooldown('b', future, 'HTTP 429');

    const rot = store.rotateAccount(1);
    assert.equal(rot.alias, 'c');
    assert.equal(rot.coolingDown, false);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('syncCurrentAuth does not overwrite a newer saved profile with a stale auth.json', () => {
  const codexHome = makeTempCodexHome();
  try {
    const store = createStore({ codexHome });
    const newer = makeAuth({
      email: 'a@example.com',
      accountId: 'acct-a',
      refreshToken: 'rt_newer',
      lastRefresh: '2026-12-18T06:00:00.000Z',
    });
    store.writeCurrentAuth(newer);
    store.saveAccount('a');

    // Simulate a stale auth.json being present on disk
    const stale = makeAuth({
      email: 'a@example.com',
      accountId: 'acct-a',
      refreshToken: 'rt_stale',
      lastRefresh: '2026-12-17T01:00:00.000Z',
    });
    store.writeCurrentAuth(stale);

    const res = store.syncCurrentAuth({ autoBackup: true });
    assert.equal(res.synced, true);
    assert.equal(res.updated, false);
    assert.equal(store.readAccount('a').obj.tokens.refresh_token, 'rt_newer');
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('saveAccount clears any existing cooldown or revoked state', () => {
  const codexHome = makeTempCodexHome();
  try {
    const store = createStore({ codexHome });
    store.writeCurrentAuth(makeAuth({ email: 'a@example.com', accountId: 'acct-a' }));
    store.saveAccount('a');
    store.markCooldown('a', new Date(Date.now() + 86_400_000).toISOString(), 'REVOKED (401)');
    assert.equal(store.isCoolingDown('a'), true);

    store.saveAccount('a');
    assert.equal(store.isCoolingDown('a'), false);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});
