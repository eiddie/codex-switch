import readline from 'node:readline';

function formatCooldownRemaining(cooldown) {
  if (!cooldown?.until) return '';
  const diffSec = Math.ceil((Date.parse(cooldown.until) - Date.now()) / 1000);
  if (diffSec <= 0) return '';
  if (typeof cooldown.reason === 'string' && /REVOKED/i.test(cooldown.reason)) {
    return ' [已吊销]';
  }
  if (diffSec < 60) return ` [冷却 ${diffSec}s]`;
  const mins = Math.ceil(diffSec / 60);
  return ` [冷却 ${mins}m]`;
}

export async function runInteractivePicker(store, { stdout = process.stdout, stdin = process.stdin } = {}) {
  const { accounts, hasUnsavedCurrent, currentInfo } = store.listAccounts();
  if (accounts.length === 0) {
    stdout.write('暂无已保存账号。请先运行 "cx save <别名>" 保存当前账号，或 "cx add <别名>" 登录新账号。\n');
    return null;
  }

  let selectedIndex = Math.max(0, accounts.findIndex((a) => a.active));
  let renderedLines = 0;

  function render() {
    if (renderedLines > 0) {
      readline.moveCursor(stdout, 0, -renderedLines);
      readline.clearScreenDown(stdout);
    }

    const lines = [];
    lines.push('选择要切换的 Codex 账号（↑/↓ 选择，Enter 切换，n 切下一个，q 退出）:');
    if (hasUnsavedCurrent) {
      lines.push(`  ! 当前登录账号 (${currentInfo?.email || '未保存'}) 尚未保存，切换时将自动备份`);
    }
    lines.push('');

    for (let i = 0; i < accounts.length; i += 1) {
      const a = accounts[i];
      const cursor = i === selectedIndex ? '>' : ' ';
      const activeMark = a.active ? '*' : ' ';
      const email = a.info?.email || '(API Key / Unknown)';
      const plan = a.info?.plan ? ` [${a.info.plan}]` : '';
      const cd = a.cooldown ? formatCooldownRemaining(a.cooldown) : '';
      lines.push(`${cursor} ${activeMark} ${a.alias.padEnd(16)} ${email}${plan}${cd}`);
    }

    stdout.write(`${lines.join('\n')}\n`);
    renderedLines = lines.length;
  }

  readline.emitKeypressEvents(stdin);
  const wasRaw = Boolean(stdin.isRaw);
  if (stdin.isTTY) {
    stdin.setRawMode(true);
  }
  stdin.resume();

  return new Promise((resolve) => {
    function cleanup(result) {
      stdin.off('keypress', onKeypress);
      if (stdin.isTTY) {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
      resolve(result);
    }

    function onKeypress(str, key) {
      if (!key) return;
      if (key.ctrl && key.name === 'c') {
        cleanup(null);
        return;
      }
      if (key.name === 'q' || key.name === 'escape') {
        cleanup(null);
        return;
      }
      if (key.name === 'up' || key.name === 'k') {
        selectedIndex = (selectedIndex - 1 + accounts.length) % accounts.length;
        render();
        return;
      }
      if (key.name === 'down' || key.name === 'j') {
        selectedIndex = (selectedIndex + 1) % accounts.length;
        render();
        return;
      }
      if (key.name === 'n') {
        cleanup({ action: 'next' });
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        cleanup({ action: 'use', alias: accounts[selectedIndex].alias });
      }
    }

    render();
    stdin.on('keypress', onKeypress);
  });
}
