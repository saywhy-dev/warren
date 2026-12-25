#!/usr/bin/env node
/**
 * 校验根目录关键工具与受管插件依赖（Whistle 运行时）是否就绪。
 * 支持 `--root=<dir>` 参数供负控单测调用。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

function parseRootArg(argv) {
  let root;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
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
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        console.error('参数错误：--root 需要指定目录路径');
        process.exit(1);
      }
      root = path.resolve(next);
      i += 1;
      continue;
    }
    console.error(`参数错误：未知参数 ${arg}（仅支持 --root=<dir>）`);
    process.exit(1);
  }
  return root ?? path.resolve(import.meta.dirname, '..');
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function binRelPath(name) {
  return path.join('node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);
}

const root = parseRootArg(process.argv.slice(2));
const requiredFiles = [
  binRelPath('oxlint'),
  binRelPath('prettier'),
  binRelPath('vitest'),
  path.join('node_modules', 'vite', 'bin', 'vite.js'),
  path.join('node_modules', 'electron', 'package.json'),
  path.join('plugins', 'whistle', 'package.json'),
  path.join('plugins', 'whistle', 'node_modules', 'whistle', 'package.json'),
  path.join('plugins', 'whistle', 'node_modules', 'whistle', 'bin', 'whistle.js'),
];

const problems = [];
for (const rel of requiredFiles) {
  if (!existsSync(path.join(root, rel))) {
    problems.push(`缺少文件: ${rel}`);
  }
}

const electronPkg = readJson(path.join(root, 'node_modules', 'electron', 'package.json'));
const whistlePluginPkg = readJson(path.join(root, 'plugins', 'whistle', 'package.json'));
const whistlePkg = readJson(path.join(root, 'plugins', 'whistle', 'node_modules', 'whistle', 'package.json'));

const expectedWhistle =
  typeof whistlePluginPkg?.dependencies?.whistle === 'string' ? whistlePluginPkg.dependencies.whistle.trim() : '';
const installedWhistle = typeof whistlePkg?.version === 'string' ? whistlePkg.version.trim() : '';
const installedElectron = typeof electronPkg?.version === 'string' ? electronPkg.version.trim() : '';

if (
  expectedWhistle &&
  installedWhistle &&
  /^\d+\.\d+\.\d+/.test(expectedWhistle) &&
  installedWhistle !== expectedWhistle
) {
  problems.push(`Whistle 版本不一致: 期望 ${expectedWhistle}，实际 ${installedWhistle}`);
}

if (problems.length > 0) {
  console.error(`受管依赖检查失败（root: ${root}）：`);
  for (const item of problems) {
    console.error(`  - ${item}`);
  }
  console.error('修复命令：npm run bootstrap:all');
  process.exit(1);
}

console.log(
  `受管依赖检查通过：node=${process.version} electron=${installedElectron || 'unknown'} whistle=${installedWhistle || 'unknown'}`,
);
