#!/usr/bin/env node
import { createStore } from '../src/store.js';
import {
  cmdAdd,
  cmdCheck,
  cmdCooldown,
  cmdCurrent,
  cmdInteractive,
  cmdList,
  cmdLogs,
  cmdProxy,
  cmdRelogin,
  cmdReload,
  cmdRemove,
  cmdRename,
  cmdRotate,
  cmdRun,
  cmdSave,
  cmdSchedule,
  cmdUsage,
  cmdUse,
  cmdWarmup,
  printHelp,
} from '../src/commands.js';

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const rest = argv.slice(1);
  const store = createStore();

  try {
    let code = 0;
    if (!cmd) {
      code = await cmdInteractive(store);
    } else if (cmd === 'help' || cmd === '-h' || cmd === '--help') {
      printHelp();
    } else if (cmd === 'list' || cmd === 'ls') {
      code = cmdList(store);
    } else if (cmd === 'current' || cmd === 'status') {
      code = cmdCurrent(store);
    } else if (cmd === 'save') {
      code = cmdSave(store, rest);
    } else if (cmd === 'use' || cmd === 'switch') {
      code = cmdUse(store, rest);
    } else if (cmd === 'next') {
      code = cmdRotate(store, 1, { args: rest });
    } else if (cmd === 'prev') {
      code = cmdRotate(store, -1, { args: rest });
    } else if (cmd === 'add') {
      code = await cmdAdd(store, rest);
    } else if (cmd === 'check') {
      code = await cmdCheck(store);
    } else if (cmd === 'usage' || cmd === 'u' || cmd === 'quota') {
      code = await cmdUsage(store, rest);
    } else if (cmd === 'warmup' || cmd === 'wake') {
      code = await cmdWarmup(store, rest);
    } else if (cmd === 'schedule') {
      code = cmdSchedule(rest);
    } else if (cmd === 'relogin') {
      code = await cmdRelogin(store, rest);
    } else if (cmd === 'run' || cmd === 'go' || cmd === 'auto') {
      code = await cmdRun(store, rest);
    } else if (cmd === 'proxy') {
      code = await cmdProxy(store, rest);
    } else if (cmd === 'rename') {
      code = cmdRename(store, rest);
    } else if (cmd === 'rm' || cmd === 'remove' || cmd === 'delete') {
      code = cmdRemove(store, rest);
    } else if (cmd === 'cooldown') {
      code = cmdCooldown(store, rest);
    } else if (cmd === 'reload') {
      code = cmdReload(store);
    } else if (cmd === 'logs') {
      code = cmdLogs(store, rest);
    } else {
      process.stderr.write(`未知命令 "${cmd}"。运行 "cx --help" 查看可用命令。\n`);
      code = 1;
    }
    process.exitCode = code;
  } catch (err) {
    process.stderr.write(`错误: ${err.message}\n`);
    process.exitCode = 1;
  }
}

main();
