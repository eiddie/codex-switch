import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  deriveDefaultAlias,
  isSameAccount,
  parseAuthJson,
  validateAlias,
} from './auth.js';

function parseTimestampMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function isAuthStrictlyOlder(candidateInfo, existingInfo) {
  if (!candidateInfo || !existingInfo) return false;
  const candRefresh = parseTimestampMs(candidateInfo.lastRefresh);
  const existRefresh = parseTimestampMs(existingInfo.lastRefresh);
  if (candRefresh !== null && existRefresh !== null && candRefresh !== existRefresh) {
    return candRefresh < existRefresh;
  }
  const candExp = typeof candidateInfo.accessTokenExp === 'number' ? candidateInfo.accessTokenExp : null;
  const existExp = typeof existingInfo.accessTokenExp === 'number' ? existingInfo.accessTokenExp : null;
  if (candExp !== null && existExp !== null && candExp !== existExp) {
    return candExp < existExp;
  }
  return false;
}

export function getDefaultCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EEXIST' || err.code === 'EBUSY')) {
        fs.copyFileSync(tmpPath, filePath);
        fs.unlinkSync(tmpPath);
      } else {
        throw err;
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function createStore({ codexHome = getDefaultCodexHome() } = {}) {
  const authPath = path.join(codexHome, 'auth.json');
  const accountsDir = path.join(codexHome, 'accounts');
  const statePath = path.join(accountsDir, 'state.json');
  const logPath = path.join(accountsDir, 'proxy.log');

  function ensureAccountsDir() {
    fs.mkdirSync(accountsDir, { recursive: true });
  }

  function accountFilePath(alias) {
    const valid = validateAlias(alias);
    return path.join(accountsDir, `${valid}.json`);
  }

  function listAccountFiles() {
    if (!fs.existsSync(accountsDir)) return [];
    return fs
      .readdirSync(accountsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'state.json')
      .map((entry) => entry.name.slice(0, -5))
      .sort((a, b) => a.localeCompare(b));
  }

  function loadState() {
    ensureAccountsDir();
    let state = { active: null, order: [], cooldowns: {}, updatedAt: null };
    if (fs.existsSync(statePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        state = {
          active: typeof parsed.active === 'string' ? parsed.active : null,
          order: Array.isArray(parsed.order) ? parsed.order : [],
          cooldowns: parsed.cooldowns && typeof parsed.cooldowns === 'object' ? parsed.cooldowns : {},
          updatedAt: parsed.updatedAt || null,
        };
      } catch {
        // corrupt state.json -> rebuild from account files
      }
    }

    const files = listAccountFiles();
    const fileSet = new Set(files);
    const reconciledOrder = state.order.filter((name) => fileSet.has(name));
    for (const name of files) {
      if (!reconciledOrder.includes(name)) {
        reconciledOrder.push(name);
      }
    }
    state.order = reconciledOrder;

    if (state.active && !fileSet.has(state.active)) {
      state.active = null;
    }

    for (const key of Object.keys(state.cooldowns)) {
      if (!fileSet.has(key)) {
        delete state.cooldowns[key];
      }
    }

    return state;
  }

  function saveState(state) {
    ensureAccountsDir();
    const nextState = {
      active: state.active || null,
      order: Array.isArray(state.order) ? state.order : [],
      cooldowns: state.cooldowns && typeof state.cooldowns === 'object' ? state.cooldowns : {},
      updatedAt: new Date().toISOString(),
    };
    atomicWriteFile(statePath, `${JSON.stringify(nextState, null, 2)}\n`);
    return nextState;
  }

  function readCurrentAuthRaw() {
    if (!fs.existsSync(authPath)) return null;
    return fs.readFileSync(authPath, 'utf8');
  }

  function readCurrentAuth() {
    const raw = readCurrentAuthRaw();
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return { raw, obj, info: parseAuthJson(obj) };
  }

  function readAccount(alias) {
    const filePath = accountFilePath(alias);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const obj = JSON.parse(raw);
    return { alias, raw, obj, info: parseAuthJson(obj) };
  }

  function writeAccountAuth(alias, authObj) {
    const valid = validateAlias(alias);
    const filePath = accountFilePath(valid);
    const serialized = `${JSON.stringify(authObj, null, 2)}\n`;
    atomicWriteFile(filePath, serialized);
    return serialized;
  }

  function writeCurrentAuth(rawOrObj) {
    const content = typeof rawOrObj === 'string'
      ? rawOrObj
      : `${JSON.stringify(rawOrObj, null, 2)}\n`;
    atomicWriteFile(authPath, content);
  }

  function findMatchingAlias(currentInfo, state = loadState()) {
    if (!currentInfo) return null;
    if (state.active) {
      const activeAcct = readAccount(state.active);
      if (activeAcct && isSameAccount(currentInfo, activeAcct.info)) {
        return state.active;
      }
    }
    for (const alias of state.order) {
      const acct = readAccount(alias);
      if (acct && isSameAccount(currentInfo, acct.info)) {
        return alias;
      }
    }
    return null;
  }

  function syncCurrentAuth({ autoBackup = true } = {}) {
    const current = readCurrentAuth();
    if (!current) {
      return { synced: false, reason: 'no_current_auth', alias: null, created: false, updated: false };
    }

    const state = loadState();
    const matched = findMatchingAlias(current.info, state);
    if (matched) {
      const saved = readAccount(matched);
      const isOlder = Boolean(saved && isAuthStrictlyOlder(current.info, saved.info));
      const changed = !saved || (!isOlder && saved.raw.trim() !== current.raw.trim());
      if (changed) {
        atomicWriteFile(accountFilePath(matched), current.raw);
      }
      if (state.active !== matched) {
        state.active = matched;
        saveState(state);
      }
      return { synced: true, alias: matched, created: false, updated: changed, info: current.info };
    }

    if (!autoBackup) {
      return { synced: false, reason: 'unsaved', alias: null, created: false, updated: false, info: current.info };
    }

    const autoAlias = deriveDefaultAlias(current.info, state.order);
    atomicWriteFile(accountFilePath(autoAlias), current.raw);
    state.order.push(autoAlias);
    state.active = autoAlias;
    saveState(state);
    return { synced: true, alias: autoAlias, created: true, updated: true, info: current.info };
  }

  function saveAccount(alias, { force = false } = {}) {
    const current = readCurrentAuth();
    if (!current) {
      throw new Error(`No active auth.json found at ${authPath}. Run "codex login" first.`);
    }

    const state = loadState();
    const targetAlias = alias ? validateAlias(alias) : deriveDefaultAlias(current.info, state.order);
    const targetPath = accountFilePath(targetAlias);

    if (fs.existsSync(targetPath) && !force) {
      const existing = readAccount(targetAlias);
      if (existing && !isSameAccount(current.info, existing.info)) {
        throw new Error(
          `Account "${targetAlias}" already exists for a different account (${existing.info.email || existing.info.accountId || 'unknown'}). Use --force to overwrite.`
        );
      }
    }

    atomicWriteFile(targetPath, current.raw);
    if (!state.order.includes(targetAlias)) {
      state.order.push(targetAlias);
    }
    delete state.cooldowns[targetAlias];
    state.active = targetAlias;
    saveState(state);
    return { alias: targetAlias, info: current.info };
  }

  function switchToAccount(alias, { syncBeforeSwitch = true, autoBackup = true } = {}) {
    const valid = validateAlias(alias);
    const target = readAccount(valid);
    if (!target) {
      throw new Error(`Account "${valid}" not found. Run "cx list" to see saved accounts.`);
    }

    let syncResult = null;
    if (syncBeforeSwitch) {
      syncResult = syncCurrentAuth({ autoBackup });
    }

    // Re-read target in case sync updated it (e.g., switching to already-active account)
    const freshTarget = readAccount(valid);
    writeCurrentAuth(freshTarget.raw);

    const state = loadState();
    state.active = valid;
    if (!state.order.includes(valid)) {
      state.order.push(valid);
    }
    saveState(state);

    return {
      alias: valid,
      info: freshTarget.info,
      syncResult,
    };
  }

  function isCoolingDown(alias, state = loadState(), nowMs = Date.now()) {
    const cd = state.cooldowns?.[alias];
    if (!cd || !cd.until) return false;
    const untilMs = Date.parse(cd.until);
    if (Number.isNaN(untilMs)) return false;
    return untilMs > nowMs;
  }

  function markCooldown(alias, untilIso, reason = 'quota exhausted') {
    const valid = validateAlias(alias);
    const state = loadState();
    state.cooldowns[valid] = {
      until: untilIso,
      reason,
      markedAt: new Date().toISOString(),
    };
    saveState(state);
  }

  function clearCooldown(alias = null) {
    const state = loadState();
    if (alias) {
      const valid = validateAlias(alias);
      delete state.cooldowns[valid];
    } else {
      state.cooldowns = {};
    }
    saveState(state);
  }

  function getNextHealthyAccount(currentAlias = null, {
    exclude = new Set(),
    step = 1,
    nowMs = Date.now(),
    allowCooledFallback = false,
  } = {}) {
    const state = loadState();
    const order = state.order;
    if (order.length === 0) return null;

    const startIdx = currentAlias && order.includes(currentAlias)
      ? order.indexOf(currentAlias)
      : (step >= 0 ? -1 : 0);

    const len = order.length;
    const delta = step >= 0 ? 1 : -1;

    // Pass 1: healthy (not cooling down) & not excluded
    for (let i = 1; i <= len; i += 1) {
      const idx = ((startIdx + delta * i) % len + len) % len;
      const candidate = order[idx];
      if (exclude.has(candidate)) continue;
      if (!isCoolingDown(candidate, state, nowMs)) {
        return { alias: candidate, coolingDown: false };
      }
    }

    if (!allowCooledFallback) return null;

    // Pass 2: fallback to next non-excluded account even if cooling down
    for (let i = 1; i <= len; i += 1) {
      const idx = ((startIdx + delta * i) % len + len) % len;
      const candidate = order[idx];
      if (exclude.has(candidate)) continue;
      return { alias: candidate, coolingDown: true };
    }
    return null;
  }

  function rotateAccount(step = 1, { nowMs = Date.now() } = {}) {
    const syncResult = syncCurrentAuth({ autoBackup: true });
    const state = loadState();
    if (state.order.length === 0) {
      throw new Error('No saved accounts. Run "cx save <name>" or "cx add <name>" first.');
    }
    if (state.order.length === 1) {
      const only = state.order[0];
      const res = switchToAccount(only, { syncBeforeSwitch: false });
      return { ...res, rotated: false, coolingDown: isCoolingDown(only, state, nowMs), syncResult };
    }

    const currentAlias = syncResult.alias || state.active;
    const exclude = currentAlias ? new Set([currentAlias]) : new Set();
    const picked = getNextHealthyAccount(currentAlias, {
      exclude,
      step,
      nowMs,
      allowCooledFallback: true,
    });

    if (!picked) {
      throw new Error('Unable to find another account to rotate to.');
    }

    const res = switchToAccount(picked.alias, { syncBeforeSwitch: false });
    return { ...res, rotated: true, coolingDown: picked.coolingDown, syncResult };
  }

  function removeAccount(alias) {
    const valid = validateAlias(alias);
    const filePath = accountFilePath(valid);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Account "${valid}" not found.`);
    }
    fs.unlinkSync(filePath);
    const state = loadState();
    const wasActive = state.active === valid;
    state.order = state.order.filter((name) => name !== valid);
    delete state.cooldowns[valid];
    if (wasActive) {
      state.active = null;
    }
    saveState(state);
    return { alias: valid, wasActive };
  }

  function renameAccount(oldAlias, newAlias) {
    const validOld = validateAlias(oldAlias);
    const validNew = validateAlias(newAlias);
    const oldPath = accountFilePath(validOld);
    const newPath = accountFilePath(validNew);
    if (!fs.existsSync(oldPath)) {
      throw new Error(`Account "${validOld}" not found.`);
    }
    if (fs.existsSync(newPath)) {
      throw new Error(`Account "${validNew}" already exists.`);
    }
    fs.renameSync(oldPath, newPath);
    const state = loadState();
    state.order = state.order.map((name) => (name === validOld ? validNew : name));
    if (state.active === validOld) {
      state.active = validNew;
    }
    if (state.cooldowns[validOld]) {
      state.cooldowns[validNew] = state.cooldowns[validOld];
      delete state.cooldowns[validOld];
    }
    saveState(state);
    return { oldAlias: validOld, newAlias: validNew };
  }

  function listAccounts(nowMs = Date.now()) {
    const state = loadState();
    const current = readCurrentAuth();
    const matchedCurrent = current ? findMatchingAlias(current.info, state) : null;

    const accounts = state.order.map((alias) => {
      const acct = readAccount(alias);
      const cd = state.cooldowns[alias];
      const coolingDown = isCoolingDown(alias, state, nowMs);
      return {
        alias,
        active: matchedCurrent ? alias === matchedCurrent : alias === state.active,
        info: acct?.info || null,
        cooldown: coolingDown ? cd : null,
      };
    });

    return {
      accounts,
      currentInfo: current?.info || null,
      currentMatchedAlias: matchedCurrent,
      hasUnsavedCurrent: Boolean(current && !matchedCurrent),
    };
  }

  function updateAccountTokens(alias, updatedAuthObj, { syncIfActive = true } = {}) {
    const valid = validateAlias(alias);
    const serialized = writeAccountAuth(valid, updatedAuthObj);
    const state = loadState();
    if (syncIfActive && state.active === valid) {
      writeCurrentAuth(serialized);
    }
    return serialized;
  }

  function appendProxyLog(message) {
    ensureAccountsDir();
    const line = `[${new Date().toISOString()}] ${message}\n`;
    fs.appendFileSync(logPath, line, 'utf8');
  }

  function readProxyLogs(tailLines = 30) {
    if (!fs.existsSync(logPath)) return [];
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-tailLines);
  }

  return {
    codexHome,
    authPath,
    accountsDir,
    statePath,
    logPath,
    loadState,
    saveState,
    readCurrentAuthRaw,
    readCurrentAuth,
    readAccount,
    writeCurrentAuth,
    writeAccountAuth,
    updateAccountTokens,
    findMatchingAlias,
    syncCurrentAuth,
    saveAccount,
    switchToAccount,
    rotateAccount,
    removeAccount,
    renameAccount,
    listAccounts,
    isCoolingDown,
    markCooldown,
    clearCooldown,
    getNextHealthyAccount,
    appendProxyLog,
    readProxyLogs,
  };
}
