#!/usr/bin/env node
/**
 * 一键干净安装根目录与受管插件依赖，并在完成后执行 check-plugin-deps.mjs。
 * 支持参数：--only-plugins / --skip-root、--dry-run、--root=<dir>。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

function parseArgs(args) {
  let dryRun = false;
  let onlyPlugins = false;
  let root;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--only-plugins' || arg === '--skip-root') {
      onlyPlugins = true;
      continue;
    }
    if (arg.startsWith('--root=')) {
      if (root !== undefined) {
        console.error('参数错误：--root 不能重复指定');
        process.exit(1);
      }
      const value = arg.slice('--root='.length).trim();
      if (!value) {
        console.error('参数错误：--root 不能为空');
        process.exit(1);
      }
      root = path.resolve(value);
      continue;
    }
    if (arg === '--root') {
      if (root !== undefined) {
        console.error('参数错误：--root 不能重复指定');
        process.exit(1);
      }
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        console.error('参数错误：--root 需要指定目录路径');
        process.exit(1);
      }
      root = path.resolve(next);
      i += 1;
      continue;
    }
    console.error(`参数错误：未知参数 ${arg}（仅支持 --only-plugins / --skip-root / --dry-run / --root=<dir>）`);
    process.exit(1);
  }

  return {
    dryRun,
    onlyPlugins,
    root: root ?? path.resolve(import.meta.dirname, '..'),
  };
}

const { dryRun, onlyPlugins, root } = parseArgs(process.argv.slice(2));
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const checkScript = path.join(import.meta.dirname, 'check-plugin-deps.mjs');

const steps = [];
if (!onlyPlugins) {
  steps.push({ label: 'root npm ci', cmd: npmCmd, args: ['ci'], cwd: root });
}
steps.push({
  label: 'whistle plugin npm ci',
  cmd: npmCmd,
  args: ['ci', '--omit=dev', '--ignore-scripts'],
  cwd: path.join(root, 'plugins', 'whistle'),
});
steps.push({
  label: 'check-plugin-deps',
  cmd: process.execPath,
  args: [checkScript, `--root=${root}`],
  cwd: root,
});

for (const step of steps) {
  const rendered = `[bootstrap-all] (${step.cwd}) ${step.cmd} ${step.args.join(' ')}`;
  if (dryRun) {
    console.log(`[dry-run] ${rendered}`);
    continue;
  }
  console.log(rendered);
  const result = spawnSync(step.cmd, step.args, {
    cwd: step.cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) {
    console.error(`执行失败（${step.label}）：${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    if (result.signal) {
      console.error(`执行被信号终止（${step.label}）：signal=${result.signal}`);
    }
    process.exit(result.status ?? 1);
  }
}
