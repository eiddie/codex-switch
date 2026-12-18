import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DEFAULT_OAUTH_CLIENT_ID, decodeJwtPayload } from './auth.js';

export const DEFAULT_OAUTH_ISSUER = 'https://auth.openai.com';
export const DEFAULT_CALLBACK_PORT = 1455;

export function generatePkce() {
  const verifier = crypto.randomBytes(64).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildAuthorizeUrl({
  challenge,
  state,
  redirectUri = `http://localhost:${DEFAULT_CALLBACK_PORT}/auth/callback`,
  clientId = DEFAULT_OAUTH_CLIENT_ID,
  issuer = DEFAULT_OAUTH_ISSUER,
}) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'openid profile email offline_access',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    state,
    originator: 'codex_cli_rs',
    prompt: 'login',
  });
  return `${issuer.replace(/\/$/, '')}/oauth/authorize?${params.toString()}`;
}

export function detectChromiumBrowser() {
  const candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LocalAppData || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      { name: 'Chrome', executable: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), incognitoFlag: '--incognito' },
      { name: 'Chrome', executable: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), incognitoFlag: '--incognito' },
      { name: 'Chrome', executable: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), incognitoFlag: '--incognito' },
      { name: 'Edge', executable: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), incognitoFlag: '--inprivate' },
      { name: 'Edge', executable: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), incognitoFlag: '--inprivate' },
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      { name: 'Chrome', executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', incognitoFlag: '--incognito' },
      { name: 'Edge', executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', incognitoFlag: '--inprivate' },
    );
  } else {
    candidates.push(
      { name: 'Chrome', executable: '/usr/bin/google-chrome', incognitoFlag: '--incognito' },
      { name: 'Chromium', executable: '/usr/bin/chromium', incognitoFlag: '--incognito' },
      { name: 'Chromium', executable: '/usr/bin/chromium-browser', incognitoFlag: '--incognito' },
      { name: 'Edge', executable: '/usr/bin/microsoft-edge', incognitoFlag: '--inprivate' },
    );
  }

  for (const c of candidates) {
    if (fs.existsSync(c.executable)) {
      return c;
    }
  }
  return null;
}

export function launchLoginBrowser(url, {
  useDefaultBrowser = false,
  platform = process.platform,
  spawnImpl = spawn,
} = {}) {
  if (!useDefaultBrowser) {
    const browser = detectChromiumBrowser();
    if (browser) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-oauth-'));
      const args = [
        browser.incognitoFlag,
        '--no-first-run',
        '--no-default-browser-check',
        '--new-window',
        `--user-data-dir=${tmpDir}`,
        url,
      ];
      const child = spawnImpl(browser.executable, args, {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return { mode: 'isolated', browserName: browser.name, child, tmpDir };
    }
  }

  if (platform === 'win32') {
    const safeUrl = url.replace(/"/g, '%22');
    const child = spawnImpl('cmd.exe', ['/d', '/c', 'start', '""', `"${safeUrl}"`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    child.unref();
  } else if (platform === 'darwin') {
    const child = spawnImpl('open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
  } else {
    const child = spawnImpl('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
  }
  return { mode: 'default', browserName: 'default browser', child: null, tmpDir: null };
}

export function cleanupLoginBrowser(handle) {
  if (!handle) return;
  if (handle.mode === 'isolated' && handle.child?.pid) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(handle.child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 3000,
        });
      } else {
        process.kill(-handle.child.pid, 'SIGTERM');
      }
    } catch {
      // browser may already be closed
    }
  }
  if (handle.tmpDir) {
    setTimeout(() => {
      try {
        fs.rmSync(handle.tmpDir, { recursive: true, force: true });
      } catch {
        // ignore locked profile cleanup
      }
    }, 800).unref();
  }
}

export async function exchangeCodeForAuth({
  code,
  verifier,
  redirectUri,
  clientId = DEFAULT_OAUTH_CLIENT_ID,
  issuer = DEFAULT_OAUTH_ISSUER,
  fetchImpl = globalThis.fetch,
}) {
  const tokenUrl = `${issuer.replace(/\/$/, '')}/oauth/token`;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: verifier,
  });

  const resp = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: body.toString(),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`OAuth token exchange failed (HTTP ${resp.status}): ${errText.slice(0, 180)}`);
  }

  const data = await resp.json();
  if (!data?.access_token || !data?.id_token) {
    throw new Error('OAuth token response missing access_token or id_token.');
  }

  const idClaims = decodeJwtPayload(data.id_token);
  const openaiAuth = idClaims?.['https://api.openai.com/auth'] || null;
  const accountId = openaiAuth?.chatgpt_account_id || null;

  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: data.id_token,
      access_token: data.access_token,
      refresh_token: data.refresh_token || null,
      account_id: accountId,
      oauth_provenance: {
        issuer: issuer.replace(/\/$/, ''),
        client_id: clientId,
      },
    },
    last_refresh: new Date().toISOString(),
  };
}

const SUCCESS_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>Codex 登录成功</title></head>
<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#0f172a;color:#f8fafc;">
  <div style="text-align:center;padding:32px;border-radius:12px;background:#1e293b;box-shadow:0 10px 30px rgba(0,0,0,.4);">
    <h2 style="margin:0 0 8px;color:#4ade80;">登录成功</h2>
    <p style="margin:0;color:#cbd5e1;">账号已保存到 cx，窗口即将自动关闭（也可手动关闭）。</p>
  </div>
  <script>setTimeout(() => { try { window.close(); } catch {} }, 1200);</script>
</body>
</html>`;

export async function runIsolatedOAuthLogin({
  useDefaultBrowser = false,
  timeoutMs = 300_000,
  port = DEFAULT_CALLBACK_PORT,
  issuer = DEFAULT_OAUTH_ISSUER,
  clientId = DEFAULT_OAUTH_CLIENT_ID,
  fetchImpl = globalThis.fetch,
  launchBrowser = launchLoginBrowser,
  stdout = process.stdout,
} = {}) {
  const { verifier, challenge } = generatePkce();
  const state = crypto.randomBytes(24).toString('hex');

  let resolveResult;
  let rejectResult;
  const resultPromise = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://localhost:${actualPort}`);
      if (reqUrl.pathname !== '/auth/callback') {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        res.end('Not Found');
        return;
      }

      const error = reqUrl.searchParams.get('error');
      const errorDesc = reqUrl.searchParams.get('error_description');
      if (error) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        res.end(`Login failed: ${error}${errorDesc ? ` (${errorDesc})` : ''}`);
        rejectResult(new Error(`OAuth login failed: ${error}${errorDesc ? ` (${errorDesc})` : ''}`));
        return;
      }

      const returnedState = reqUrl.searchParams.get('state');
      const code = reqUrl.searchParams.get('code');
      if (!code || returnedState !== state) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        res.end('Invalid OAuth state or missing code.');
        rejectResult(new Error('Invalid OAuth callback state or missing authorization code.'));
        return;
      }

      const authObj = await exchangeCodeForAuth({
        code,
        verifier,
        redirectUri,
        clientId,
        issuer,
        fetchImpl,
      });

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
      res.end(SUCCESS_HTML, () => resolveResult(authObj));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        res.end(`Login exchange error: ${err.message}`);
      }
      rejectResult(err);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`本地回调端口 ${port} 已被占用（可能有另一个登录流程正在进行）。请关闭后重试，或使用 --device-auth。`));
      } else {
        reject(err);
      }
    });
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const actualPort = server.address().port;
  const redirectUri = `http://localhost:${actualPort}/auth/callback`;
  const authorizeUrl = buildAuthorizeUrl({ challenge, state, redirectUri, clientId, issuer });

  const browserHandle = launchBrowser(authorizeUrl, { useDefaultBrowser });
  if (browserHandle.mode === 'isolated') {
    stdout.write(`已自动打开隔离的 ${browserHandle.browserName} 隐私窗口，请在窗口中直接登录（不会影响已保存的旧账号）...\n`);
  } else {
    stdout.write('已在默认浏览器中打开登录页面（请直接登录目标账号，切勿点击旧账号的“退出登录”）...\n');
    stdout.write(`如浏览器未自动打开，请手动复制链接打开:\n${authorizeUrl}\n`);
  }

  let timer = null;
  const onSigInt = () => rejectResult(new Error('已取消登录。'));
  process.once('SIGINT', onSigInt);

  try {
    const authObj = await Promise.race([
      resultPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('登录超时，请重试。')), timeoutMs);
      }),
    ]);
    return authObj;
  } finally {
    if (timer) clearTimeout(timer);
    process.off('SIGINT', onSigInt);
    await new Promise((resolve) => {
      const forceCloseTimer = setTimeout(() => {
        server.closeAllConnections?.();
        resolve();
      }, 150);
      forceCloseTimer.unref();
      server.close(() => {
        clearTimeout(forceCloseTimer);
        resolve();
      });
      server.closeIdleConnections?.();
    });
    // Brief delay so the browser renders the "登录成功" page before closing
    setTimeout(() => cleanupLoginBrowser(browserHandle), 900).unref();
  }
}
