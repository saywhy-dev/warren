/**
 * 零外部 Node 依赖的独立 `warren` CLI 启动器管理模块。
 *
 * 通过 `ELECTRON_RUN_AS_NODE=1 exec "$WARREN_APP_EXEC" "$WARREN_CLI_ENTRY" "$@"`
 * 复用随包已签名的 Warren 可执行文件运行 Resources/bin/warren.mjs，无需用户安装 Node.js 或 npm。
 * 本模块不 import electron，以便 node --test 直接无头验证。
 */
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CliInstallResult, CliLauncherStatus } from '../shared/types.ts';
import { resolveRepoPath } from './runtime-path.ts';
import { ignoreExpectedCleanupError } from '../shared/expected-error.ts';

export const CLI_LAUNCHER_MARKER = '# managed-by: warren-cli-launcher';

export interface CliLauncherOptions {
  /** 启动器写入路径，默认 `~/.local/bin/warren`。 */
  launcherPath?: string;
  /** 当前应用的 Warren（或测试时 node）可执行文件路径。 */
  appExecPath?: string;
  /** 当前应用的 `bin/warren.mjs` 入口脚本路径。 */
  cliScriptPath?: string;
  /** 覆盖 `process.env.PATH` 供检测和测试。 */
  pathEnv?: string;
  /** 覆盖用户主目录供生成 `~/.local/bin` PATH 片段和测试。 */
  homeDir?: string;
  /** 当目标路径已存在受 Warren 管理的启动器时是否允许覆写（默认 true；绝不允许覆盖非受控用户文件或软链）。 */
  forceOverwriteWarren?: boolean;
}

function defaultHomeDir(options?: CliLauncherOptions): string {
  return options?.homeDir ?? os.homedir();
}

export function defaultCliLauncherPath(options?: CliLauncherOptions): string {
  return path.join(defaultHomeDir(options), '.local', 'bin', 'warren');
}

export function resolveCurrentCliScriptPath(): string {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const packagedEntry = path.join(resourcesPath, 'bin', 'warren.mjs');
    try {
      if (lstatSync(packagedEntry).isFile()) return packagedEntry;
    } catch (err) {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'cli-launcher:packagedEntry' });
    }
  }
  return resolveRepoPath(['bin', 'warren.mjs']);
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function parseShellSingleQuotedAssignment(content: string, key: string): string | undefined {
  const re = new RegExp(`^${key}='((?:[^']|'\\\\'')*)'$`, 'm');
  const match = re.exec(content);
  if (!match) return undefined;
  return match[1]!.replaceAll("'\\''", "'");
}

const EXPECTED_FILE_PROBE_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR']);

function isExecutableFile(target: string): boolean {
  if (!target) return false;
  try {
    if (!statSync(target).isFile()) return false;
    accessSync(target, constants.X_OK);
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code && EXPECTED_FILE_PROBE_CODES.has(code)) return false;
    console.warn('[cli-launcher] isExecutableFile failed:', err);
    return false;
  }
}

function isReadableFile(target: string): boolean {
  if (!target) return false;
  try {
    if (!statSync(target).isFile()) return false;
    accessSync(target, constants.R_OK);
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code && EXPECTED_FILE_PROBE_CODES.has(code)) return false;
    console.warn('[cli-launcher] isReadableFile failed:', err);
    return false;
  }
}

function normalizeDirForPath(dir: string, homeDir: string): string {
  const expanded = dir === '~' ? homeDir : dir.startsWith('~/') ? path.join(homeDir, dir.slice(2)) : dir;
  return path.resolve(expanded);
}

function buildPathSnippet(launcherDir: string, homeDir: string): string {
  const defaultLocalBin = path.resolve(homeDir, '.local', 'bin');
  if (path.resolve(launcherDir) === defaultLocalBin) {
    return 'export PATH="$HOME/.local/bin:$PATH"';
  }
  return `export PATH=${shellSingleQuote(launcherDir)}:"$PATH"`;
}

/** 生成受 Warren 托管的零外部 Node 依赖 POSIX 启动器脚本。 */
export function renderCliLauncherScript(appExecPath: string, cliScriptPath: string): string {
  return [
    '#!/bin/sh',
    CLI_LAUNCHER_MARKER,
    'set -eu',
    `WARREN_APP_EXEC=${shellSingleQuote(appExecPath)}`,
    `WARREN_CLI_ENTRY=${shellSingleQuote(cliScriptPath)}`,
    'if [ ! -x "$WARREN_APP_EXEC" ]; then',
    '  echo "错误：未找到可执行程序 $WARREN_APP_EXEC（应用可能已被移动或删除）。请在 Warren 桌面端设置「Agent 接入」中点击「修复命令行链接」。" >&2',
    '  exit 127',
    'fi',
    'if [ ! -f "$WARREN_CLI_ENTRY" ]; then',
    '  echo "错误：未找到 CLI 入口脚本 $WARREN_CLI_ENTRY（应用可能已被移动或版本损坏）。请在 Warren 桌面端设置「Agent 接入」中点击「修复命令行链接」。" >&2',
    '  exit 127',
    'fi',
    'ELECTRON_RUN_AS_NODE=1 exec "$WARREN_APP_EXEC" "$WARREN_CLI_ENTRY" "$@"',
    '',
  ].join('\n');
}

/** 检查目标启动器路径状态（不写磁盘，不覆盖冲突文件）。 */
export function inspectCliLauncher(options?: CliLauncherOptions): CliLauncherStatus {
  const homeDir = defaultHomeDir(options);
  const launcherPath = path.resolve(options?.launcherPath ?? defaultCliLauncherPath(options));
  const currentAppExecPath = options?.appExecPath ?? process.execPath;
  const currentCliScriptPath = options?.cliScriptPath ?? resolveCurrentCliScriptPath();
  const launcherDir = path.dirname(launcherPath);
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? '';
  const pathSnippet = buildPathSnippet(launcherDir, homeDir);
  const normalizedLauncherDir = path.resolve(launcherDir);
  const inPath = pathEnv
    .split(path.delimiter)
    .filter(Boolean)
    .some((segment) => normalizeDirForPath(segment, homeDir) === normalizedLauncherDir);

  let exists = false;
  let isRegularFile = false;
  try {
    const stat = lstatSync(launcherPath);
    exists = true;
    isRegularFile = stat.isFile();
  } catch {
    exists = false;
  }

  if (!exists) {
    return {
      launcherPath,
      installed: false,
      managedByWarren: false,
      conflictExistingFile: false,
      brokenTarget: false,
      targetAppExecPath: '',
      targetCliScriptPath: '',
      currentAppExecPath,
      currentCliScriptPath,
      inPath,
      pathSnippet,
    };
  }

  if (!isRegularFile) {
    return {
      launcherPath,
      installed: true,
      managedByWarren: false,
      conflictExistingFile: true,
      brokenTarget: false,
      targetAppExecPath: '',
      targetCliScriptPath: '',
      currentAppExecPath,
      currentCliScriptPath,
      inPath,
      pathSnippet,
    };
  }

  let content = '';
  try {
    content = readFileSync(launcherPath, 'utf8');
  } catch {
    return {
      launcherPath,
      installed: true,
      managedByWarren: false,
      conflictExistingFile: true,
      brokenTarget: false,
      targetAppExecPath: '',
      targetCliScriptPath: '',
      currentAppExecPath,
      currentCliScriptPath,
      inPath,
      pathSnippet,
    };
  }

  const managedByWarren = content.includes(CLI_LAUNCHER_MARKER);
  if (!managedByWarren) {
    return {
      launcherPath,
      installed: true,
      managedByWarren: false,
      conflictExistingFile: true,
      brokenTarget: false,
      targetAppExecPath: '',
      targetCliScriptPath: '',
      currentAppExecPath,
      currentCliScriptPath,
      inPath,
      pathSnippet,
    };
  }

  const targetAppExecPath = parseShellSingleQuotedAssignment(content, 'WARREN_APP_EXEC') ?? '';
  const targetCliScriptPath = parseShellSingleQuotedAssignment(content, 'WARREN_CLI_ENTRY') ?? '';
  const brokenTarget = !isExecutableFile(targetAppExecPath) || !isReadableFile(targetCliScriptPath);

  return {
    launcherPath,
    installed: true,
    managedByWarren: true,
    conflictExistingFile: false,
    brokenTarget,
    targetAppExecPath,
    targetCliScriptPath,
    currentAppExecPath,
    currentCliScriptPath,
    inPath,
    pathSnippet,
  };
}

/** 安装或修复受控 `warren` 启动器（拒绝静默覆盖非 Warren 同名文件或软链）。 */
export function installCliLauncher(options?: CliLauncherOptions): CliInstallResult {
  const before = inspectCliLauncher(options);
  if (before.conflictExistingFile) {
    return {
      ok: false,
      launcherPath: before.launcherPath,
      conflict: true,
      message: `目标路径已存在非 Warren 管理的同名文件或链接，已拒绝覆盖：${before.launcherPath}`,
      status: before,
    };
  }
  if (before.installed && before.managedByWarren && options?.forceOverwriteWarren === false) {
    return {
      ok: false,
      launcherPath: before.launcherPath,
      message: `目标路径已存在受 Warren 管理的命令行启动器，未开启覆写：${before.launcherPath}`,
      status: before,
    };
  }
  if (!isExecutableFile(before.currentAppExecPath)) {
    return {
      ok: false,
      launcherPath: before.launcherPath,
      message: `当前 Warren 可执行文件不可用：${before.currentAppExecPath}`,
      status: before,
    };
  }
  if (!isReadableFile(before.currentCliScriptPath)) {
    return {
      ok: false,
      launcherPath: before.launcherPath,
      message: `当前 CLI 入口脚本不可用：${before.currentCliScriptPath}`,
      status: before,
    };
  }

  const dir = path.dirname(before.launcherPath);
  const tmpPath = `${before.launcherPath}.tmp-${randomUUID()}`;
  const script = renderCliLauncherScript(before.currentAppExecPath, before.currentCliScriptPath);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, script, { encoding: 'utf8', mode: 0o755 });
    chmodSync(tmpPath, 0o755);
    renameSync(tmpPath, before.launcherPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch (cleanupErr) {
      ignoreExpectedCleanupError(cleanupErr, 'enoent', { context: 'cli-launcher:unlinkTmp' });
    }
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      launcherPath: before.launcherPath,
      message: `写入命令行启动器失败：${msg}`,
      status: inspectCliLauncher(options),
    };
  }

  const after = inspectCliLauncher(options);
  const repaired = before.installed && before.managedByWarren && before.brokenTarget;
  return {
    ok: true,
    launcherPath: after.launcherPath,
    message: repaired
      ? `已修复 warren 命令行启动器：${after.launcherPath}`
      : `已安装 warren 命令行启动器：${after.launcherPath}`,
    status: after,
  };
}

/** 安全卸载 `warren` 启动器（仅删除含受控标记的文件，绝不误删用户自有程序）。 */
export function uninstallCliLauncher(options?: CliLauncherOptions): CliInstallResult {
  const before = inspectCliLauncher(options);
  if (!before.installed) {
    return {
      ok: true,
      launcherPath: before.launcherPath,
      message: '未检测到已安装的 warren 命令行启动器。',
      status: before,
    };
  }
  if (!before.managedByWarren) {
    return {
      ok: false,
      launcherPath: before.launcherPath,
      conflict: true,
      message: `目标路径不是由 Warren 管理的启动器，已拒绝删除：${before.launcherPath}`,
      status: before,
    };
  }
  try {
    unlinkSync(before.launcherPath);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      launcherPath: before.launcherPath,
      message: `卸载命令行启动器失败：${msg}`,
      status: inspectCliLauncher(options),
    };
  }
  const after = inspectCliLauncher(options);
  return {
    ok: true,
    launcherPath: after.launcherPath,
    message: `已卸载 warren 命令行启动器：${after.launcherPath}`,
    status: after,
  };
}
