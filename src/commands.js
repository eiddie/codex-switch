import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { shortAccountId, validateAlias } from './auth.js';
import { isAccessTokenExpiring, refreshAccountAuth, DEFAULT_TOKEN_URL } from './refresh.js';
import { startFailoverProxy, REVOKED_COOLDOWN_MS } from './proxy.js';
import { runInteractivePicker } from './interactive.js';
import { runIsolatedOAuthLogin } from './oauth.js';

export const DEFAULT_HEALTH_CHECK_URL = 'https://chatgpt.com/backend-api/codex/models?client_version=0.178.0';
export const DEFAULT_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
export const DEFAULT_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';
export const DEFAULT_WARMUP_MODEL = 'gpt-6.3-astra';
export const SCHEDULE_TASK_NAME = 'CodexSwitchWarmup';

function formatTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

function isRevokedCooldown(cooldown) {
  return Boolean(cooldown && typeof cooldown.reason === 'string' && /REVOKED/i.test(cooldown.reason));
}

function syncRevokedCooldown(store, alias, status, nowMs = Date.now()) {
  if (status === 'revoked') {
    const untilIso = new Date(nowMs + REVOKED_COOLDOWN_MS).toISOString();
    store.markCooldown(alias, untilIso, `REVOKED (401) — run "cx relogin ${alias}"`);
  } else if (status === 'ok') {
    const state = store.loadState();
    if (isRevokedCooldown(state.cooldowns[alias])) {
      store.clearCooldown(alias);
    }
  }
}

function formatCooldown(cooldown) {
  if (!cooldown?.until) return 'ready';
  const diffSec = Math.ceil((Date.parse(cooldown.until) - Date.now()) / 1000);
  if (diffSec <= 0) return 'ready';
  if (isRevokedCooldown(cooldown)) return 'revoked';
  if (diffSec < 60) return `cooldown(${diffSec}s)`;
  return `cooldown(${Math.ceil(diffSec / 60)}m)`;
}

function quoteWinArg(arg) {
  if (arg === '') return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

export function spawnCodex(args, { env = process.env, stdio = 'inherit' } = {}) {
  if (process.platform === 'win32') {
    const cmdLine = ['codex', ...args.map(quoteWinArg)].join(' ');
    return spawn(cmdLine, {
      stdio,
      env,
      shell: true,
    });
  }
  return spawn('codex', args, {
    stdio,
    env,
    shell: false,
  });
}

export function buildProxyCodexArgs(proxyBaseUrl, userArgs = []) {
  const codexBase = `${proxyBaseUrl}/backend-api/codex`;
  return [
    '--disable', 'daemon_auto_start',
    '-c', 'model_provider=cx_proxy',
    '-c', 'model_providers.cx_proxy.name=OpenAI',
    '-c', `model_providers.cx_proxy.base_url=${codexBase}`,
    '-c', 'model_providers.cx_proxy.wire_api=responses',
    '-c', 'model_providers.cx_proxy.requires_openai_auth=true',
    '-c', 'model_providers.cx_proxy.supports_websockets=false',
    ...userArgs,
  ];
}

export function restartCodexDaemon(store, { force = false } = {}) {
  const daemonPidPath = path.join(store.codexHome, 'app-server-daemon', 'daemon.pid');
  if (!force && !fs.existsSync(daemonPidPath)) {
    return { restarted: false, reason: 'not_running' };
  }

  const env = { ...process.env, CODEX_HOME: store.codexHome };
  const args = ['app-server', 'daemon', 'restart'];
  const result = process.platform === 'win32'
    ? spawnSync(['codex', ...args].join(' '), {
      env,
      shell: true,
      encoding: 'utf8',
      timeout: 8000,
    })
    : spawnSync('codex', args, {
      env,
      shell: false,
      encoding: 'utf8',
      timeout: 8000,
    });

  if (result.status === 0) {
    return { restarted: true };
  }
  return {
    restarted: false,
    reason: 'failed',
    error: result.error?.message || (result.stderr || result.stdout || '').trim() || `exit ${result.status}`,
  };
}

function maybeReloadDaemon(store, args, stdout) {
  if (Array.isArray(args) && args.includes('--no-reload')) return;
  const res = restartCodexDaemon(store, { force: false });
  if (res.restarted) {
    stdout.write('已重载 Codex 后台守护进程（app-server-daemon），新账号已立即生效。\n');
  } else if (res.reason === 'failed') {
    stdout.write(`提示: 自动重载 Codex 守护进程失败（${res.error}），可手动运行 "cx reload"。\n`);
  }
}

export function printHelp(stdout = process.stdout) {
  stdout.write(`cx (codex-switch) - Codex 多账号切换与无感自动故障转移工具

用法:
  cx                              交互式方向键选择并切换账号
  cx run [codex 参数...]          启动本地透明代理并运行 codex（额度用完自动无感切换）
  cx proxy [--port 18080]         前台启动常驻本地故障转移代理
  cx list | ls                    查看所有已保存账号及状态
  cx save [别名] [--force]        保存当前已登录的 ~/.codex/auth.json
  cx use <别名> | switch <别名>   切换到指定账号（自动回写刷新后的 token）
  cx next | prev                  一键轮换到下一个 / 上一个账号
  cx add [别名] [--browser|--device-auth] 自动弹出隔离隐私窗口登录新账号（不吊销旧账号）
  cx check                        并发检测所有已保存账号的在线令牌状态（有效 / 已吊销）
  cx usage | u | quota [--json]   查看所有账号的 5h/7d 使用量百分比与本地重置时间
  cx warmup | wake [--dry-run]    并发唤醒尚未启动 5h 窗口的账号，对齐重置时间（支持 --all / --model）
  cx schedule set <HH:mm>         设置 Windows 每日定时自动执行 cx warmup（status / off）
  cx relogin [别名] [--browser]   重新登录指定账号，或自动批量重登所有已吊销账号
  cx current | status             查看当前激活账号详情
  cx rename <旧别名> <新别名>     重命名账号别名
  cx rm <别名> | remove <别名>    删除已保存的账号快照
  cx cooldown clear [别名]        清除账号冷却状态
  cx reload                       手动重启 Codex 后台守护进程以重载当前账号
  cx logs [--tail 30]             查看代理自动切换日志
  cx help                         显示本帮助信息

示例:
  cx save main                    将当前登录账号保存为 main
  cx add work                     登录并保存第二个账号 work
  cx run                          以无感自动切换模式启动 Codex
  cx run "重构登录模块并补测试"    带自动切换保护直接执行任务
  cx next                         手动一键切到下一个账号
`);
}

export function cmdList(store, { stdout = process.stdout } = {}) {
  const { accounts, hasUnsavedCurrent, currentInfo } = store.listAccounts();
  if (accounts.length === 0) {
    stdout.write('暂无已保存账号。\n');
    if (hasUnsavedCurrent) {
      stdout.write(`检测到当前已登录账号: ${currentInfo?.email || 'unknown'}（尚未保存，可运行 "cx save <别名>" 保存）\n`);
    }
    return 0;
  }

  const header = `${' '.padEnd(2)} ${'ALIAS'.padEnd(16)} ${'EMAIL'.padEnd(30)} ${'PLAN'.padEnd(10)} ${'STATUS'.padEnd(15)} LAST_REFRESH`;
  stdout.write(`${header}\n`);
  stdout.write(`${'-'.repeat(header.length + 12)}\n`);

  for (const a of accounts) {
    const mark = a.active ? '*' : ' ';
    const email = (a.info?.email || (a.info?.hasApiKey ? '(API Key)' : '-')).slice(0, 29);
    const plan = (a.info?.plan || '-').slice(0, 9);
    const status = formatCooldown(a.cooldown);
    const refreshed = formatTime(a.info?.lastRefresh);
    stdout.write(`${mark}  ${a.alias.padEnd(16)} ${email.padEnd(30)} ${plan.padEnd(10)} ${status.padEnd(15)} ${refreshed}\n`);
  }

  if (hasUnsavedCurrent) {
    stdout.write(`\n提示: 当前 ~/.codex/auth.json (${currentInfo?.email || 'unknown'}) 尚未保存，可运行 "cx save" 保存。\n`);
  }
  return 0;
}

export function cmdCurrent(store, { stdout = process.stdout } = {}) {
  const current = store.readCurrentAuth();
  if (!current) {
    stdout.write(`当前未登录（未找到 ${store.authPath}）。\n`);
    return 1;
  }
  const matched = store.findMatchingAlias(current.info);
  stdout.write(`Active Profile : ${matched || '(未保存，建议运行 cx save)'}\n`);
  stdout.write(`Email          : ${current.info.email || '-'}\n`);
  stdout.write(`Plan           : ${current.info.plan || '-'}\n`);
  stdout.write(`Auth Mode      : ${current.info.authMode}\n`);
  stdout.write(`Account ID     : ${shortAccountId(current.info.accountId)}\n`);
  stdout.write(`Last Refresh   : ${formatTime(current.info.lastRefresh)}\n`);
  return 0;
}

export function cmdSave(store, args, { stdout = process.stdout } = {}) {
  const force = args.includes('--force') || args.includes('-f');
  const positional = args.filter((a) => !a.startsWith('-'));
  const alias = positional[0];
  const res = store.saveAccount(alias, { force });
  stdout.write(`已保存账号 "${res.alias}" (${res.info.email || res.info.authMode}${res.info.plan ? `, ${res.info.plan}` : ''})。\n`);
  return 0;
}

export function cmdUse(store, args, { stdout = process.stdout } = {}) {
  const positional = args.filter((a) => !a.startsWith('-'));
  const alias = positional[0];
  if (!alias) {
    throw new Error('请指定要切换的账号别名，例如: cx use work');
  }
  const res = store.switchToAccount(alias);
  if (res.syncResult?.created) {
    stdout.write(`已自动备份原未保存账号为 "${res.syncResult.alias}"。\n`);
  }
  stdout.write(`已切换到账号 "${res.alias}" (${res.info.email || res.info.authMode}${res.info.plan ? `, ${res.info.plan}` : ''})。\n`);
  const stateAfterSwitch = store.loadState();
  if (store.isCoolingDown(res.alias, stateAfterSwitch) && isRevokedCooldown(stateAfterSwitch.cooldowns[res.alias])) {
    stdout.write(`警告: 账号 "${res.alias}" 已被标记为已吊销（401），建议先运行 "cx relogin ${res.alias}" 重新登录。\n`);
  }
  maybeReloadDaemon(store, args, stdout);
  return 0;
}

export function cmdRotate(store, step, { stdout = process.stdout, args = [] } = {}) {
  const res = store.rotateAccount(step);
  if (res.syncResult?.created) {
    stdout.write(`已自动备份原未保存账号为 "${res.syncResult.alias}"。\n`);
  }
  if (!res.rotated) {
    stdout.write(`当前仅保存了 1 个账号 "${res.alias}"，无需轮换。\n`);
    return 0;
  }
  const cdNote = res.coolingDown ? '（注意：所有账号均在冷却中，已按顺序轮换）' : '';
  stdout.write(`已切换到账号 "${res.alias}" (${res.info.email || res.info.authMode}${res.info.plan ? `, ${res.info.plan}` : ''})${cdNote}。\n`);
  maybeReloadDaemon(store, args, stdout);
  return 0;
}

export function cmdReload(store, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const res = restartCodexDaemon(store, { force: true });
  if (res.restarted) {
    stdout.write('已重启 Codex 后台守护进程（app-server-daemon），最新登录态已生效。\n');
    return 0;
  }
  stderr.write(`重启 Codex 后台守护进程失败: ${res.error || res.reason}\n`);
  return 1;
}

export function cmdRename(store, args, { stdout = process.stdout } = {}) {
  const [oldAlias, newAlias] = args;
  if (!oldAlias || !newAlias) {
    throw new Error('用法: cx rename <旧别名> <新别名>');
  }
  const res = store.renameAccount(oldAlias, newAlias);
  stdout.write(`已将账号 "${res.oldAlias}" 重命名为 "${res.newAlias}"。\n`);
  return 0;
}

export function cmdRemove(store, args, { stdout = process.stdout } = {}) {
  const alias = args[0];
  if (!alias) {
    throw new Error('用法: cx rm <别名>');
  }
  const res = store.removeAccount(alias);
  stdout.write(`已删除账号快照 "${res.alias}"。${res.wasActive ? '（注意：当前 ~/.codex/auth.json 未被删除）' : ''}\n`);
  return 0;
}

export function cmdCooldown(store, args, { stdout = process.stdout } = {}) {
  if (args[0] !== 'clear') {
    throw new Error('用法: cx cooldown clear [别名]');
  }
  const alias = args[1] || null;
  store.clearCooldown(alias);
  stdout.write(alias ? `已清除账号 "${alias}" 的冷却状态。\n` : '已清除所有账号的冷却状态。\n');
  return 0;
}

export function cmdLogs(store, args, { stdout = process.stdout } = {}) {
  let tail = 30;
  const idx = args.indexOf('--tail');
  if (idx !== -1 && args[idx + 1]) {
    const parsed = Number(args[idx + 1]);
    if (!Number.isNaN(parsed) && parsed > 0) tail = parsed;
  }
  const lines = store.readProxyLogs(tail);
  if (lines.length === 0) {
    stdout.write('暂无代理切换日志。\n');
    return 0;
  }
  stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

export async function checkSingleAccount(acct, {
  fetchImpl = globalThis.fetch,
  checkUrl = DEFAULT_HEALTH_CHECK_URL,
  timeoutMs = 8000,
} = {}) {
  if (!acct?.obj?.tokens?.access_token) {
    if (acct?.obj?.OPENAI_API_KEY) {
      return { alias: acct.alias, status: 'api_key', code: null, detail: 'API Key (skipped)' };
    }
    return { alias: acct.alias, status: 'invalid', code: null, detail: 'missing access_token' };
  }

  const headers = {
    authorization: `Bearer ${acct.obj.tokens.access_token}`,
    'user-agent': 'codex-cli/0.178.0',
  };
  if (acct.obj.tokens.account_id) {
    headers['chatgpt-account-id'] = acct.obj.tokens.account_id;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(checkUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (resp.status === 200) {
      return { alias: acct.alias, status: 'ok', code: 200, detail: 'OK (200)' };
    }
    if (resp.status === 401) {
      return { alias: acct.alias, status: 'revoked', code: 401, detail: 'REVOKED (401)' };
    }
    if (resp.status === 429) {
      return { alias: acct.alias, status: 'rate_limited', code: 429, detail: 'RATE_LIMITED (429)' };
    }
    return { alias: acct.alias, status: 'error', code: resp.status, detail: `HTTP ${resp.status}` };
  } catch (err) {
    return {
      alias: acct.alias,
      status: 'error',
      code: null,
      detail: err.name === 'AbortError' ? 'TIMEOUT' : `ERR (${err.message.slice(0, 40)})`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatDurationShort(seconds) {
  if (typeof seconds !== 'number' || Number.isNaN(seconds) || seconds <= 0) return 'now';
  const total = Math.ceil(seconds);
  if (total < 60) return `${total}s`;
  const mins = Math.floor(total / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h${pad2(remMins)}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${pad2(remHours)}h` : `${days}d`;
}

export function formatLocalResetTime(resetAtUnixSec, nowDate = new Date()) {
  if (typeof resetAtUnixSec !== 'number' || Number.isNaN(resetAtUnixSec)) return '';
  const d = new Date(resetAtUnixSec * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const sameDay =
    d.getFullYear() === nowDate.getFullYear() &&
    d.getMonth() === nowDate.getMonth() &&
    d.getDate() === nowDate.getDate();
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (sameDay) return hhmm;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm}`;
}

export function isWindowIdle(win) {
  if (!win || typeof win !== 'object') return false;
  if (typeof win.used_percent === 'number' && win.used_percent > 0) return false;
  const limitSec = typeof win.limit_window_seconds === 'number' ? win.limit_window_seconds : 18000;
  const resetAfter = typeof win.reset_after_seconds === 'number' ? win.reset_after_seconds : null;
  if (resetAfter === null) return false;
  return resetAfter >= limitSec - 1;
}

export function formatWindowCell(win, nowDate = new Date()) {
  if (!win || typeof win !== 'object') return '-';
  if (isWindowIdle(win)) return '0% (未启动)';
  const pct = typeof win.used_percent === 'number' ? `${Math.round(win.used_percent)}%` : '?%';
  const afterSec = typeof win.reset_after_seconds === 'number'
    ? win.reset_after_seconds
    : (typeof win.reset_at === 'number' ? win.reset_at - Math.floor(nowDate.getTime() / 1000) : null);
  const localTime = formatLocalResetTime(win.reset_at, nowDate);
  if (afterSec === null && !localTime) return pct;
  const parts = [];
  if (afterSec !== null) parts.push(formatDurationShort(afterSec));
  if (localTime) parts.push(localTime);
  return `${pct} (${parts.join(' / ')})`;
}

export function readDefaultModel(codexHome) {
  try {
    const configPath = path.join(codexHome, 'config.toml');
    if (!fs.existsSync(configPath)) return DEFAULT_WARMUP_MODEL;
    const text = fs.readFileSync(configPath, 'utf8');
    const match = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
    return match ? match[1].trim() : DEFAULT_WARMUP_MODEL;
  } catch {
    return DEFAULT_WARMUP_MODEL;
  }
}

export async function fetchAccountUsage(acct, {
  fetchImpl = globalThis.fetch,
  usageUrl = DEFAULT_USAGE_URL,
  timeoutMs = 8000,
} = {}) {
  if (!acct?.obj?.tokens?.access_token) {
    if (acct?.obj?.OPENAI_API_KEY) {
      return { alias: acct.alias, status: 'api_key', code: null, detail: 'API_KEY', data: null };
    }
    return { alias: acct.alias, status: 'invalid', code: null, detail: 'INVALID', data: null };
  }

  const headers = {
    authorization: `Bearer ${acct.obj.tokens.access_token}`,
    'user-agent': 'codex-cli/0.178.0',
    accept: 'application/json',
  };
  if (acct.obj.tokens.account_id) {
    headers['chatgpt-account-id'] = acct.obj.tokens.account_id;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(usageUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (resp.status === 401) {
      return { alias: acct.alias, status: 'revoked', code: 401, detail: 'REVOKED', data: null };
    }
    if (resp.status === 429) {
      return { alias: acct.alias, status: 'limit', code: 429, detail: 'LIMIT', data: null };
    }
    if (!resp.ok) {
      return { alias: acct.alias, status: 'error', code: resp.status, detail: `HTTP ${resp.status}`, data: null };
    }
    const data = await resp.json();
    const rl = data?.rate_limit || null;
    const isLimited = Boolean(rl && (rl.limit_reached || rl.allowed === false));
    const credits = data?.credits || null;
    let detail = isLimited ? 'LIMIT' : 'OK';
    if (credits?.unlimited) {
      detail = 'UNLIM';
    } else if (credits?.has_credits && isLimited && !credits?.overage_limit_reached) {
      detail = 'CREDITS';
    }
    return {
      alias: acct.alias,
      status: isLimited ? 'limit' : 'ok',
      code: 200,
      detail,
      data: {
        email: data?.email || null,
        planType: data?.plan_type || null,
        allowed: rl?.allowed ?? null,
        limitReached: rl?.limit_reached ?? null,
        primaryWindow: rl?.primary_window || null,
        secondaryWindow: rl?.secondary_window || null,
        credits: credits
          ? {
            hasCredits: Boolean(credits.has_credits),
            unlimited: Boolean(credits.unlimited),
            balance: credits.balance ?? null,
            overageLimitReached: Boolean(credits.overage_limit_reached),
          }
          : null,
      },
    };
  } catch (err) {
    return {
      alias: acct.alias,
      status: 'error',
      code: null,
      detail: err.name === 'AbortError' ? 'TIMEOUT' : 'ERR',
      data: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function cmdUsage(store, args = [], {
  stdout = process.stdout,
  fetchImpl = globalThis.fetch,
  usageUrl = DEFAULT_USAGE_URL,
  nowDate = new Date(),
} = {}) {
  const asJson = args.includes('--json');
  const { accounts } = store.listAccounts();
  if (accounts.length === 0) {
    if (asJson) {
      stdout.write('[]\n');
    } else {
      stdout.write('暂无已保存账号。\n');
    }
    return 0;
  }

  if (!asJson) {
    stdout.write(`正在查询 ${accounts.length} 个账号的实时使用量与重置时间...\n`);
  }

  const results = await Promise.all(
    accounts.map(async (item) => {
      const acct = store.readAccount(item.alias);
      const usage = await fetchAccountUsage(acct, { fetchImpl, usageUrl });
      return { ...item, usage };
    })
  );

  for (const r of results) {
    syncRevokedCooldown(store, r.alias, r.usage.status, nowDate.getTime());
  }

  if (asJson) {
    const safeOut = results.map((r) => ({
      alias: r.alias,
      active: r.active,
      email: r.usage.data?.email || r.info?.email || null,
      plan: r.usage.data?.planType || r.info?.plan || null,
      status: r.usage.status,
      detail: r.usage.detail,
      primaryWindow: r.usage.data?.primaryWindow || null,
      secondaryWindow: r.usage.data?.secondaryWindow || null,
      credits: r.usage.data?.credits || null,
    }));
    stdout.write(`${JSON.stringify(safeOut, null, 2)}\n`);
    return 0;
  }

  const header = `${' '.padEnd(2)} ${'ALIAS'.padEnd(14)} ${'PLAN'.padEnd(8)} ${'STATUS'.padEnd(9)} ${'5H USED (RESET)'.padEnd(25)} ${'7D USED (RESET)'.padEnd(29)} EMAIL`;
  stdout.write(`${header}\n`);
  stdout.write(`${'-'.repeat(header.length + 18)}\n`);

  for (const r of results) {
    const mark = r.active ? '*' : ' ';
    const plan = (r.usage.data?.planType || r.info?.plan || '-').slice(0, 7);
    const status = r.usage.detail.slice(0, 8);
    const pCell = r.usage.data ? formatWindowCell(r.usage.data.primaryWindow, nowDate) : '-';
    const sCell = r.usage.data ? formatWindowCell(r.usage.data.secondaryWindow, nowDate) : '-';
    const email = r.usage.data?.email || r.info?.email || '-';
    stdout.write(`${mark}  ${r.alias.padEnd(14)} ${plan.padEnd(8)} ${status.padEnd(9)} ${pCell.padEnd(25)} ${sCell.padEnd(29)} ${email}\n`);
  }

  const healthy = results
    .filter((r) => r.usage.status === 'ok' && r.usage.data)
    .sort((a, b) => {
      const ap = a.usage.data.primaryWindow?.used_percent ?? 0;
      const bp = b.usage.data.primaryWindow?.used_percent ?? 0;
      if (ap !== bp) return ap - bp;
      const as = a.usage.data.secondaryWindow?.used_percent ?? 0;
      const bs = b.usage.data.secondaryWindow?.used_percent ?? 0;
      return as - bs;
    });

  if (healthy.length > 1) {
    const best = healthy[0];
    const bp = best.usage.data.primaryWindow?.used_percent ?? 0;
    const bs = best.usage.data.secondaryWindow?.used_percent ?? 0;
    stdout.write(`\n当前剩余额度最充裕: "${best.alias}"（5h 已用 ${Math.round(bp)}%，7d 已用 ${Math.round(bs)}%）${best.active ? '（已激活）' : `，可运行 "cx use ${best.alias}" 切换`}。\n`);
  }

  const revoked = results.filter((r) => r.usage.status === 'revoked');
  if (revoked.length > 0) {
    stdout.write(`提示: 有 ${revoked.length} 个账号已吊销（${revoked.map((r) => r.alias).join(', ')}），可运行 "cx relogin" 重新登录。\n`);
  }
  return 0;
}

export async function warmupSingleAccount(store, alias, {
  model = readDefaultModel(store.codexHome),
  fetchImpl = globalThis.fetch,
  responsesUrl = DEFAULT_RESPONSES_URL,
  tokenUrl = DEFAULT_TOKEN_URL,
  timeoutMs = 20_000,
  nowMs = Date.now(),
} = {}) {
  const acct = store.readAccount(alias);
  if (!acct?.obj?.tokens?.access_token) {
    return { alias, ok: false, reason: 'missing access_token' };
  }

  let authObj = acct.obj;
  if (authObj.tokens.refresh_token && isAccessTokenExpiring(authObj, 60, nowMs)) {
    try {
      authObj = await refreshAccountAuth(authObj, { fetchImpl, tokenUrl, now: () => new Date(nowMs) });
      store.updateAccountTokens(alias, authObj, { syncIfActive: true });
    } catch (err) {
      return { alias, ok: false, reason: `refresh failed (${err.status || err.message})` };
    }
  }

  const sendPing = async (currentAuth) => {
    const headers = {
      authorization: `Bearer ${currentAuth.tokens.access_token}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'user-agent': 'codex-cli/0.178.0',
      originator: 'codex_cli_rs',
    };
    if (currentAuth.tokens.account_id) {
      headers['chatgpt-account-id'] = currentAuth.tokens.account_id;
    }

    const payload = {
      model,
      instructions: 'Reply with ok.',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      store: false,
      stream: true,
      reasoning: { effort: 'low' },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(responsesUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (resp.ok && resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        try {
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
        } finally {
          reader.releaseLock();
        }
      } else if (typeof resp.text === 'function') {
        const errText = await resp.text().catch(() => '');
        return { ok: resp.ok, status: resp.status, bodyText: errText };
      }
      return { ok: resp.ok, status: resp.status, bodyText: '' };
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let res = await sendPing(authObj);
    if (res.status === 401 && authObj.tokens.refresh_token) {
      try {
        authObj = await refreshAccountAuth(authObj, { fetchImpl, tokenUrl, now: () => new Date(nowMs) });
        store.updateAccountTokens(alias, authObj, { syncIfActive: true });
        res = await sendPing(authObj);
      } catch (err) {
        return { alias, ok: false, reason: `HTTP 401 & refresh failed` };
      }
    }
    if (res.ok) {
      return { alias, ok: true, reason: 'warmed' };
    }
    const snippet = (res.bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return { alias, ok: false, status: res.status, reason: `HTTP ${res.status}${snippet ? `: ${snippet}` : ''}` };
  } catch (err) {
    return { alias, ok: false, reason: err.name === 'AbortError' ? 'TIMEOUT' : err.message.slice(0, 60) };
  }
}

export async function cmdWarmup(store, args = [], {
  stdout = process.stdout,
  fetchImpl = globalThis.fetch,
  usageUrl = DEFAULT_USAGE_URL,
  responsesUrl = DEFAULT_RESPONSES_URL,
  tokenUrl = DEFAULT_TOKEN_URL,
  nowDate = new Date(),
} = {}) {
  const forceAll = args.includes('--all') || args.includes('--force') || args.includes('-f');
  const dryRun = args.includes('--dry-run');
  let model = readDefaultModel(store.codexHome);
  const modelIdx = args.indexOf('--model');
  if (modelIdx !== -1 && args[modelIdx + 1]) {
    model = args[modelIdx + 1];
  }

  const targetAliases = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--model') {
      i += 1;
      continue;
    }
    if (!args[i].startsWith('-')) {
      targetAliases.push(validateAlias(args[i]));
    }
  }

  const { accounts } = store.listAccounts();
  if (accounts.length === 0) {
    stdout.write('暂无已保存账号。\n');
    return 0;
  }

  const selected = targetAliases.length > 0
    ? accounts.filter((a) => targetAliases.includes(a.alias))
    : accounts;

  if (selected.length === 0) {
    throw new Error(`未找到指定账号: ${targetAliases.join(', ')}`);
  }

  stdout.write(`正在检查 ${selected.length} 个账号的 5h 窗口状态（模型: ${model}${dryRun ? '，预览模式' : ''}）...\n`);

  const inspected = await Promise.all(
    selected.map(async (item) => {
      const acct = store.readAccount(item.alias);
      const usage = await fetchAccountUsage(acct, { fetchImpl, usageUrl });
      return { ...item, usage };
    })
  );

  const plan = inspected.map((r) => {
    if (r.usage.status === 'revoked') return { ...r, action: 'SKIP', note: '已吊销 (401)' };
    if (r.usage.status === 'limit') return { ...r, action: 'SKIP', note: '已达限额' };
    if (r.usage.status === 'api_key') return { ...r, action: 'SKIP', note: 'API Key' };
    if (r.usage.status !== 'ok') return { ...r, action: 'SKIP', note: r.usage.detail };

    const pWin = r.usage.data?.primaryWindow;
    const idle = isWindowIdle(pWin);
    if (!idle && !forceAll) {
      return { ...r, action: 'SKIP', note: '5h 窗口已启动' };
    }
    return { ...r, action: 'WARM', note: idle ? '未启动，将唤醒' : '强制唤醒 (--all)' };
  });

  const toWarm = plan.filter((p) => p.action === 'WARM');

  let finalRows = plan.map((p) => ({
    alias: p.alias,
    active: p.active,
    action: p.action === 'WARM' && dryRun ? 'WOULD_WARM' : p.action,
    resetCell: p.usage.data ? formatWindowCell(p.usage.data.primaryWindow, nowDate) : '-',
    note: p.note,
    ok: true,
  }));

  if (toWarm.length > 0 && !dryRun) {
    stdout.write(`正在并发唤醒 ${toWarm.length} 个账号：${toWarm.map((t) => t.alias).join(', ')}...\n`);
    const warmResults = await Promise.all(
      toWarm.map(async (item) => {
        const res = await warmupSingleAccount(store, item.alias, {
          model,
          fetchImpl,
          responsesUrl,
          tokenUrl,
          nowMs: nowDate.getTime(),
        });
        let updatedUsage = item.usage;
        if (res.ok) {
          const acct = store.readAccount(item.alias);
          updatedUsage = await fetchAccountUsage(acct, { fetchImpl, usageUrl });
        }
        return { alias: item.alias, res, updatedUsage };
      })
    );

    const byAlias = new Map(warmResults.map((w) => [w.alias, w]));
    finalRows = finalRows.map((row) => {
      const w = byAlias.get(row.alias);
      if (!w) return row;
      if (w.res.ok) {
        const pWin = w.updatedUsage.data?.primaryWindow;
        let resetCell = '已启动';
        if (pWin) {
          resetCell = isWindowIdle(pWin)
            ? `0% (${formatDurationShort(pWin.reset_after_seconds)}${pWin.reset_at ? ` / ${formatLocalResetTime(pWin.reset_at, nowDate)}` : ''})`
            : formatWindowCell(pWin, nowDate);
        }
        return {
          ...row,
          action: 'WARMED',
          resetCell,
          note: '已触发 5h 计时',
          ok: true,
        };
      }
      return {
        ...row,
        action: 'FAILED',
        note: w.res.reason,
        ok: false,
      };
    });
  }

  const header = `${' '.padEnd(2)} ${'ALIAS'.padEnd(14)} ${'ACTION'.padEnd(12)} ${'5H WINDOW'.padEnd(25)} NOTE`;
  stdout.write(`${header}\n`);
  stdout.write(`${'-'.repeat(header.length + 22)}\n`);
  for (const r of finalRows) {
    const mark = r.active ? '*' : ' ';
    stdout.write(`${mark}  ${r.alias.padEnd(14)} ${r.action.padEnd(12)} ${r.resetCell.padEnd(25)} ${r.note}\n`);
  }

  const warmedCount = finalRows.filter((r) => r.action === 'WARMED').length;
  const failedCount = finalRows.filter((r) => r.action === 'FAILED').length;
  if (dryRun) {
    stdout.write(`\n预览完成：共 ${toWarm.length} 个账号待唤醒，${finalRows.length - toWarm.length} 个跳过（未发送请求）。\n`);
  } else if (toWarm.length === 0) {
    stdout.write('\n所有可用账号的 5h 窗口均已启动，无需唤醒。\n');
  } else {
    stdout.write(`\n唤醒完成：成功 ${warmedCount} 个${failedCount > 0 ? `，失败 ${failedCount} 个` : ''}，跳过 ${finalRows.length - toWarm.length} 个（仅在当前激活账号发生令牌刷新时同步 auth.json）。\n`);
  }

  return failedCount > 0 ? 1 : 0;
}

export function cmdSchedule(args = [], {
  stdout = process.stdout,
  stderr = process.stderr,
  platform = process.platform,
  execSyncImpl = spawnSync,
} = {}) {
  if (platform !== 'win32') {
    stderr.write('cx schedule 目前仅支持 Windows 计划任务（Linux/macOS 可使用 cron 调用 "cx warmup"）。\n');
    return 1;
  }

  const sub = args[0] || 'status';
  if (sub === 'set') {
    const timeStr = args[1];
    if (!timeStr || !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeStr)) {
      throw new Error('请提供 24 小时制时间，例如: cx schedule set 08:50');
    }
    const binPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cx.js');
    const taskCmd = `"${process.execPath}" "${binPath}" warmup`;
    const res = execSyncImpl('schtasks', [
      '/Create',
      '/SC', 'DAILY',
      '/TN', SCHEDULE_TASK_NAME,
      '/TR', taskCmd,
      '/ST', timeStr,
      '/F',
    ], { encoding: 'utf8', windowsHide: true });

    if (res.status === 0) {
      stdout.write(`已设置每日定时任务 "${SCHEDULE_TASK_NAME}"：每天 ${timeStr} 自动执行 cx warmup。\n`);
      return 0;
    }
    stderr.write(`创建定时任务失败: ${(res.stderr || res.stdout || '').trim()}\n`);
    return res.status || 1;
  }

  if (sub === 'off' || sub === 'remove' || sub === 'delete') {
    const res = execSyncImpl('schtasks', ['/Delete', '/TN', SCHEDULE_TASK_NAME, '/F'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (res.status === 0) {
      stdout.write(`已移除每日定时任务 "${SCHEDULE_TASK_NAME}"。\n`);
      return 0;
    }
    stdout.write(`定时任务 "${SCHEDULE_TASK_NAME}" 不存在或已移除。\n`);
    return 0;
  }

  if (sub === 'status') {
    const res = execSyncImpl('schtasks', ['/Query', '/TN', SCHEDULE_TASK_NAME, '/FO', 'LIST'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (res.status !== 0) {
      stdout.write('尚未设置每日定时唤醒任务。可运行 "cx schedule set 08:50" 开启。\n');
      return 0;
    }
    const lines = (res.stdout || '').split(/\r?\n/).filter((l) => /TaskName|Next Run Time|Status|Last Run Time|任务名|下次运行时间|状态|上次运行时间/.test(l));
    stdout.write(lines.length > 0 ? `${lines.join('\n')}\n` : `${res.stdout}\n`);
    return 0;
  }

  throw new Error('用法: cx schedule <set HH:mm | status | off>');
}

export async function cmdCheck(store, {
  stdout = process.stdout,
  fetchImpl = globalThis.fetch,
  checkUrl = DEFAULT_HEALTH_CHECK_URL,
} = {}) {
  const { accounts } = store.listAccounts();
  if (accounts.length === 0) {
    stdout.write('暂无已保存账号。\n');
    return 0;
  }

  stdout.write(`正在检测 ${accounts.length} 个账号的在线令牌状态...\n`);
  const results = await Promise.all(
    accounts.map(async (item) => {
      const acct = store.readAccount(item.alias);
      const health = await checkSingleAccount(acct, { fetchImpl, checkUrl });
      return { ...item, health };
    })
  );

  for (const r of results) {
    syncRevokedCooldown(store, r.alias, r.health.status);
  }

  const header = `${' '.padEnd(2)} ${'ALIAS'.padEnd(16)} ${'EMAIL'.padEnd(30)} ${'PLAN'.padEnd(10)} HEALTH`;
  stdout.write(`${header}\n`);
  stdout.write(`${'-'.repeat(header.length + 14)}\n`);

  for (const r of results) {
    const mark = r.active ? '*' : ' ';
    const email = (r.info?.email || '-').slice(0, 29);
    const plan = (r.info?.plan || '-').slice(0, 9);
    stdout.write(`${mark}  ${r.alias.padEnd(16)} ${email.padEnd(30)} ${plan.padEnd(10)} ${r.health.detail}\n`);
  }

  const revoked = results.filter((r) => r.health.status === 'revoked');
  const healthy = results.filter((r) => r.health.status === 'ok');
  const activeItem = results.find((r) => r.active);

  if (activeItem && activeItem.health.status === 'revoked' && healthy.length > 0) {
    stdout.write(`\n提示: 当前激活账号 "${activeItem.alias}" 已失效，可运行 "cx use ${healthy[0].alias}" 立即切到有效账号。\n`);
  }
  if (revoked.length > 0) {
    stdout.write(`提示: 有 ${revoked.length} 个账号令牌已吊销（${revoked.map((r) => r.alias).join(', ')}），可运行 "cx relogin" 一键自动弹窗重新登录。\n`);
  }
  return revoked.length > 0 ? 1 : 0;
}

export async function cmdAdd(store, args, {
  stdout = process.stdout,
  stderr = process.stderr,
  oauthLoginImpl = runIsolatedOAuthLogin,
} = {}) {
  const deviceAuth = args.includes('--device-auth');
  const useDefaultBrowser = args.includes('--browser');
  const positional = args.filter((a) => !a.startsWith('-'));
  const targetAlias = positional[0] ? validateAlias(positional[0]) : null;

  // Backup/sync current auth before adding new account
  const previousRaw = store.readCurrentAuthRaw();
  const syncResult = store.syncCurrentAuth({ autoBackup: true });
  if (syncResult.created) {
    stdout.write(`已自动备份当前账号为 "${syncResult.alias}"。\n`);
  }

  if (deviceAuth) {
    stdout.write('正在启动 codex login --device-auth（建议在无痕窗口完成登录，完成后直接关闭窗口，勿点退出登录）...\n');
    const exitCode = await new Promise((resolve) => {
      const child = spawnCodex(['login', '--device-auth'], { stdio: 'inherit' });
      child.on('exit', (code) => resolve(code ?? 1));
      child.on('error', (err) => {
        stderr.write(`启动 codex login 失败: ${err.message}\n`);
        resolve(1);
      });
    });

    if (exitCode !== 0) {
      if (previousRaw !== null) {
        store.writeCurrentAuth(previousRaw);
        stdout.write('登录未完成，已自动恢复原账号登录状态。\n');
      }
      return exitCode;
    }

    const saved = store.saveAccount(targetAlias, { force: Boolean(targetAlias) });
    store.clearCooldown(saved.alias);
    stdout.write(`新账号已保存并激活为 "${saved.alias}" (${saved.info.email || saved.info.authMode}${saved.info.plan ? `, ${saved.info.plan}` : ''})。\n`);
    maybeReloadDaemon(store, args, stdout);
    return 0;
  }

  // Default: zero-hassle auto-isolated OAuth login
  const authObj = await oauthLoginImpl({ useDefaultBrowser, stdout });
  store.writeCurrentAuth(authObj);
  const saved = store.saveAccount(targetAlias, { force: Boolean(targetAlias) });
  store.clearCooldown(saved.alias);
  stdout.write(`新账号已保存并激活为 "${saved.alias}" (${saved.info.email || saved.info.authMode}${saved.info.plan ? `, ${saved.info.plan}` : ''})。\n`);
  maybeReloadDaemon(store, args, stdout);
  return 0;
}

export async function cmdRelogin(store, args, {
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = globalThis.fetch,
  checkUrl = DEFAULT_HEALTH_CHECK_URL,
  oauthLoginImpl = runIsolatedOAuthLogin,
} = {}) {
  const flags = args.filter((a) => a.startsWith('-'));
  const positional = args.filter((a) => !a.startsWith('-'));

  if (positional.length > 0) {
    const alias = validateAlias(positional[0]);
    const existing = store.readAccount(alias);
    if (!existing) {
      throw new Error(`账号 "${alias}" 不存在，请使用 "cx add ${alias}" 新增。`);
    }
    stdout.write(`正在重新登录账号 "${alias}" (${existing.info.email || '-'})...\n`);
    return cmdAdd(store, [alias, ...flags], { stdout, stderr, oauthLoginImpl });
  }

  const { accounts } = store.listAccounts();
  if (accounts.length === 0) {
    stdout.write('暂无已保存账号。\n');
    return 0;
  }

  stdout.write(`正在检查 ${accounts.length} 个账号，筛查需要重新登录的账号...\n`);
  const checks = await Promise.all(
    accounts.map(async (item) => {
      const acct = store.readAccount(item.alias);
      const health = await checkSingleAccount(acct, { fetchImpl, checkUrl });
      return { ...item, health };
    })
  );

  const revoked = checks.filter((c) => c.health.status === 'revoked');
  if (revoked.length === 0) {
    stdout.write('所有已保存账号均有效，无需重新登录。\n');
    return 0;
  }

  stdout.write(`发现 ${revoked.length} 个已吊销账号：${revoked.map((r) => r.alias).join(', ')}。将依次自动弹出隔离登录窗口：\n`);
  for (let i = 0; i < revoked.length; i += 1) {
    const item = revoked[i];
    stdout.write(`\n[${i + 1}/${revoked.length}] 请登录账号 "${item.alias}" (${item.info?.email || '-'})...\n`);
    const code = await cmdAdd(store, [item.alias, '--no-reload', ...flags], { stdout, stderr, oauthLoginImpl });
    if (code !== 0) {
      return code;
    }
  }

  maybeReloadDaemon(store, flags, stdout);
  stdout.write('\n全部已吊销账号重新登录完成！可运行 "cx check" 确认状态。\n');
  return 0;
}

export async function cmdRun(store, args, {
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = globalThis.fetch,
  checkUrl = DEFAULT_HEALTH_CHECK_URL,
  spawnCodexImpl = spawnCodex,
  startProxyImpl = startFailoverProxy,
} = {}) {
  const skipCheck = args.includes('--no-check');
  const codexUserArgs = args.filter((a) => a !== '--no-check');

  // Ensure current auth is saved/synced before starting proxy
  const syncResult = store.syncCurrentAuth({ autoBackup: true });
  if (syncResult.created) {
    stdout.write(`[cx] 已自动保存当前登录账号为 "${syncResult.alias}"。\n`);
  }

  // Pre-flight check so Codex doesn't start with a known-revoked/cooling-down auth.json
  const state = store.loadState();
  if (state.order.length > 0) {
    const activeAlias = state.active || state.order[0];
    let needSwitch = store.isCoolingDown(activeAlias, state);
    if (!needSwitch && !skipCheck) {
      const acct = store.readAccount(activeAlias);
      if (acct) {
        const health = await checkSingleAccount(acct, { fetchImpl, checkUrl, timeoutMs: 5000 });
        syncRevokedCooldown(store, activeAlias, health.status);
        if (health.status === 'revoked') {
          needSwitch = true;
        }
      }
    }
    if (needSwitch) {
      const next = store.getNextHealthyAccount(activeAlias, {
        exclude: new Set([activeAlias]),
        allowCooledFallback: false,
      });
      if (next) {
        store.switchToAccount(next.alias, { syncBeforeSwitch: false });
        stdout.write(`[cx] 检测到当前账号 "${activeAlias}" 不可用，已自动切换到健康账号 "${next.alias}"。\n`);
      } else {
        stderr.write('[cx] 警告: 所有已保存账号当前均处于冷却或已吊销状态，建议先运行 "cx relogin"。\n');
      }
    }
  }

  const proxy = await startProxyImpl({ store, port: 0, fetchImpl });
  const codexArgs = buildProxyCodexArgs(proxy.baseUrl, codexUserArgs);

  let child = null;
  const onSigInt = () => {
    if (child && !child.killed) child.kill('SIGINT');
  };
  const onSigTerm = () => {
    if (child && !child.killed) child.kill('SIGTERM');
  };
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  let exitCode = 0;
  try {
    exitCode = await new Promise((resolve) => {
      child = spawnCodexImpl(codexArgs, { stdio: 'inherit' });
      child.on('exit', (code) => resolve(code ?? 0));
      child.on('error', (err) => {
        stderr.write(`[cx] 启动 codex 失败: ${err.message}\n`);
        resolve(1);
      });
    });
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    await proxy.close();
  }

  const switches = proxy.getSwitchEvents();
  if (switches.length > 0) {
    const chain = [switches[0].from, ...switches.map((s) => s.to)].join(' -> ');
    stdout.write(`\n[cx] 本次会话共自动无感切换 ${switches.length} 次账号: ${chain}\n`);
  }
  return exitCode;
}

export async function cmdProxy(store, args, { stdout = process.stdout } = {}) {
  let port = 18080;
  let host = '127.0.0.1';
  const portIdx = args.indexOf('--port');
  if (portIdx !== -1 && args[portIdx + 1]) {
    port = Number(args[portIdx + 1]);
  }
  const hostIdx = args.indexOf('--host');
  if (hostIdx !== -1 && args[hostIdx + 1]) {
    host = args[hostIdx + 1];
  }

  store.syncCurrentAuth({ autoBackup: true });

  const proxy = await startFailoverProxy({
    store,
    host,
    port,
    onSwitch: (ev) => {
      stdout.write(`[${ev.timestamp}] 自动切换账号: ${ev.from} -> ${ev.to} (${ev.reason})\n`);
    },
  });

  stdout.write(`cx 本地无感故障转移代理已启动: ${proxy.baseUrl}\n`);
  stdout.write(`状态查询: ${proxy.baseUrl}/__cx/status\n`);
  stdout.write('按 Ctrl+C 停止。\n');

  await new Promise((resolve) => {
    const stop = async () => {
      await proxy.close();
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return 0;
}

export async function cmdInteractive(store, { stdout = process.stdout, stdin = process.stdin } = {}) {
  if (!stdin.isTTY || !stdout.isTTY) {
    return cmdList(store, { stdout });
  }
  const result = await runInteractivePicker(store, { stdout, stdin });
  if (!result) return 0;
  if (result.action === 'next') {
    return cmdRotate(store, 1, { stdout });
  }
  if (result.action === 'use') {
    return cmdUse(store, [result.alias], { stdout });
  }
  return 0;
}
