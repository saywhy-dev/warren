/**
 * macOS `.app` 同卷父目录原子替换与秒级回滚安装器（纯 Node，零顶层运行时 `import electron`）。
 *
 * 安全设计：
 * 1. 前置退化门控：非 macOS / 开发态 / 非 `.app` bundle / `-preview` 包 / 未过签名校验 /
 *    只读卷 `/Volumes/...` / `AppTranslocation` 随机路径 / 父目录无写权限，一律退化为打开目录手动替换；
 * 2. 同卷暂存：在目标 `.app` 同级父目录创建 `.warren-update-staging-<ts>-<nonce>` 解压并验证
 *    `Contents/Info.plist` 与 `statSync(parentDir).dev === statSync(stagedApp).dev`（防 `EXDEV`）；
 * 3. 零注入替换脚本：所有路径均通过环境变量（`WARREN_OLD_PID` / `WARREN_TARGET_APP` /
 *    `WARREN_STAGED_APP` / `WARREN_BACKUP_APP` / `WARREN_STAGING_DIR`）传给 `/bin/sh`，
 *    脚本内绝无字符串拼接路径；第二步 `mv` 失败立即回滚 `.old` 备份恢复原 `.app`。
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import { clearPendingUpdate, writePendingUpdate } from './boot-receipt.ts';
import { isPreviewReleaseName } from './compare.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_WAIT_MAX_SECS = 30;
const MAX_WAIT_SECS_CAP = 120;

export interface AutoReplaceEligibilityInput {
  readonly platform?: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly appBundlePath?: string;
  readonly targetVersion: string;
  readonly targetTag?: string;
  readonly channel?: 'stable' | 'preview';
  readonly verifiedTeamId?: string;
  readonly requireVerifiedSignature?: boolean;
  readonly checkParentWritable?: (parentDir: string) => boolean;
}

export interface AutoReplaceEligibility {
  readonly canAutoReplaceApp: boolean;
  readonly appBundlePath?: string;
  readonly parentDir?: string;
  readonly fallbackReason?: string;
}

export interface LaunchMacAtomicUpdateOptions {
  readonly homeDir: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly targetTag?: string;
  readonly channel?: 'stable' | 'preview';
  readonly verifiedTeamId?: string;
  readonly requireVerifiedSignature?: boolean;
  readonly zipPath: string;
  readonly expectedSha256?: string;
  readonly execPath: string;
  readonly appBundlePath?: string;
  readonly isPackaged: boolean;
  readonly platform?: NodeJS.Platform;
  readonly oldPid?: number;
  readonly waitMaxSecs?: number;
  readonly skipRelaunch?: boolean;
  readonly nowTs?: number;
  readonly pathEnv?: string;
  readonly checkParentWritable?: (parentDir: string) => boolean;
  readonly extractZip?: (zipPath: string, stagingDir: string) => Promise<void>;
  readonly stripQuarantine?: (stagedAppPath: string) => Promise<void>;
  readonly verifyStagedApp?: (
    stagedAppPath: string,
    expectedTeamId: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
}

export type LaunchMacAtomicUpdateResult =
  | {
      readonly ok: true;
      readonly appBundlePath: string;
      readonly stagingDir: string;
      readonly stagedAppPath: string;
      readonly backupAppPath: string;
      readonly scriptPath: string;
      readonly pid?: number;
    }
  | {
      readonly ok: false;
      readonly fallbackReason: string;
    };

/** 从可执行文件路径向上解析所属 `.app` 目录路径。 */
export function findAppBundlePath(execPath: string): string | undefined {
  let current = path.resolve(execPath);
  for (;;) {
    if (current.endsWith('.app')) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function defaultCheckWritable(dir: string): boolean {
  try {
    accessSync(dir, fsConstants.W_OK | fsConstants.X_OK);
    return true;
  } catch (error) {
    console.warn('[app-install-mac] 父目录写权限探测未通过:', error instanceof Error ? error.message : String(error));
    return false;
  }
}

/** 判定当前环境是否满足 macOS `.app` 同卷原子就地替换全部前置门控。 */
export function evaluateAutoReplaceEligibility(input: AutoReplaceEligibilityInput): AutoReplaceEligibility {
  const platform = input.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { canAutoReplaceApp: false, fallbackReason: '当前系统不是 macOS，请打开安装包目录手动更新' };
  }
  if (!input.isPackaged) {
    return { canAutoReplaceApp: false, fallbackReason: '开发态运行不支持就地替换应用包，请打开安装包目录手动更新' };
  }
  const bundlePath = input.appBundlePath ? path.resolve(input.appBundlePath) : findAppBundlePath(input.execPath);
  if (!bundlePath || !bundlePath.endsWith('.app')) {
    return { canAutoReplaceApp: false, fallbackReason: '未运行在打包的 .app 应用包内，请打开安装包目录手动更新' };
  }
  if (
    input.channel === 'preview' ||
    isPreviewReleaseName(input.targetTag ?? '') ||
    isPreviewReleaseName(input.targetVersion)
  ) {
    return {
      canAutoReplaceApp: false,
      appBundlePath: bundlePath,
      fallbackReason: '预览构建未走正式公证自动替换通道，请打开安装包目录手动拖入替换',
    };
  }
  const requireSig = input.requireVerifiedSignature ?? true;
  if (requireSig && !input.verifiedTeamId?.trim()) {
    return {
      canAutoReplaceApp: false,
      appBundlePath: bundlePath,
      fallbackReason: '安装包尚未完成 Apple Developer ID 签名与 Team ID 校验，请打开安装包目录手动替换',
    };
  }
  const realBundlePath = (() => {
    try {
      return realpathSync(bundlePath);
    } catch (error) {
      ignoreExpectedCleanupError(error, 'enoent', { context: 'app-install-mac.realpathBundle' });
      return bundlePath;
    }
  })();
  if (bundlePath.startsWith('/Volumes/') || realBundlePath.startsWith('/Volumes/')) {
    return {
      canAutoReplaceApp: false,
      appBundlePath: bundlePath,
      fallbackReason: '当前应用运行在只读挂载卷（/Volumes/...）内，请先拖入「应用程序」目录后再更新',
    };
  }
  if (bundlePath.includes('/AppTranslocation/') || realBundlePath.includes('/AppTranslocation/')) {
    return {
      canAutoReplaceApp: false,
      appBundlePath: bundlePath,
      fallbackReason: '当前应用处于 macOS AppTranslocation 随机隔离路径，请先拖入「应用程序」目录后再更新',
    };
  }
  const parentDir = path.dirname(bundlePath);
  const checkWritable = input.checkParentWritable ?? defaultCheckWritable;
  if (!checkWritable(parentDir)) {
    return {
      canAutoReplaceApp: false,
      appBundlePath: bundlePath,
      parentDir,
      fallbackReason: '当前应用所在父目录无写入权限，请打开安装包目录手动拖入替换',
    };
  }
  return {
    canAutoReplaceApp: true,
    appBundlePath: bundlePath,
    parentDir,
  };
}

/**
 * 确定性 `/bin/sh` 原子替换辅助脚本（零路径拼接，全部参数通过环境变量读取）。
 */
export function buildAtomicReplaceScript(): string {
  return [
    '#!/bin/sh',
    'set -u',
    '',
    'if [ -z "${WARREN_OLD_PID:-}" ] || [ -z "${WARREN_TARGET_APP:-}" ] || [ -z "${WARREN_STAGED_APP:-}" ] || [ -z "${WARREN_BACKUP_APP:-}" ]; then',
    '  exit 2',
    'fi',
    '',
    'case "$WARREN_OLD_PID" in',
    "  ''|*[!0-9]*) exit 2 ;;",
    'esac',
    '',
    'max_wait="${WARREN_WAIT_MAX_SECS:-30}"',
    'case "$max_wait" in',
    "  ''|*[!0-9]*) max_wait=30 ;;",
    'esac',
    '',
    'max_ticks=$((max_wait * 5))',
    'tick=0',
    'while kill -0 "$WARREN_OLD_PID" 2>/dev/null; do',
    '  if [ "$tick" -ge "$max_ticks" ]; then',
    '    if [ -n "${WARREN_STAGING_DIR:-}" ] && [ -d "$WARREN_STAGING_DIR" ]; then',
    '      rm -rf -- "$WARREN_STAGING_DIR"',
    '    fi',
    '    exit 3',
    '  fi',
    '  sleep 0.2',
    '  tick=$((tick + 1))',
    'done',
    '',
    'if [ ! -d "$WARREN_STAGED_APP" ] || [ ! -f "$WARREN_STAGED_APP/Contents/Info.plist" ]; then',
    '  if [ -n "${WARREN_STAGING_DIR:-}" ] && [ -d "$WARREN_STAGING_DIR" ]; then',
    '    rm -rf -- "$WARREN_STAGING_DIR"',
    '  fi',
    '  exit 4',
    'fi',
    '',
    'if [ -e "$WARREN_BACKUP_APP" ]; then',
    '  rm -rf -- "$WARREN_BACKUP_APP"',
    'fi',
    '',
    'if ! mv -- "$WARREN_TARGET_APP" "$WARREN_BACKUP_APP"; then',
    '  if [ -n "${WARREN_STAGING_DIR:-}" ] && [ -d "$WARREN_STAGING_DIR" ]; then',
    '    rm -rf -- "$WARREN_STAGING_DIR"',
    '  fi',
    '  exit 5',
    'fi',
    '',
    'if ! mv -- "$WARREN_STAGED_APP" "$WARREN_TARGET_APP"; then',
    '  if [ -e "$WARREN_BACKUP_APP" ]; then',
    '    mv -- "$WARREN_BACKUP_APP" "$WARREN_TARGET_APP" || exit 7',
    '  fi',
    '  if [ -n "${WARREN_STAGING_DIR:-}" ] && [ -d "$WARREN_STAGING_DIR" ]; then',
    '    rm -rf -- "$WARREN_STAGING_DIR"',
    '  fi',
    '  exit 6',
    'fi',
    '',
    'if [ -n "${WARREN_STAGING_DIR:-}" ] && [ -d "$WARREN_STAGING_DIR" ]; then',
    '  rm -rf -- "$WARREN_STAGING_DIR"',
    'fi',
    '',
    'if [ "${WARREN_SKIP_RELAUNCH:-0}" != "1" ]; then',
    '  open -n "$WARREN_TARGET_APP"',
    'fi',
    'exit 0',
    '',
  ].join('\n');
}

async function defaultExtractZip(zipPath: string, stagingDir: string): Promise<void> {
  await execFileAsync('/usr/bin/ditto', ['-x', '-k', zipPath, stagingDir], { timeout: 120_000 });
}

async function defaultStripQuarantine(stagedAppPath: string): Promise<void> {
  try {
    await execFileAsync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', stagedAppPath], { timeout: 15_000 });
  } catch (error) {
    console.warn(
      '[app-install-mac] 剥离 com.apple.quarantine 跳过:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function defaultVerifyStagedApp(
  stagedAppPath: string,
  expectedTeamId: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const requiredTeam = expectedTeamId.trim();
  if (!requiredTeam) {
    return { ok: false, reason: '缺少预期的 Apple Team ID，拒绝安装未核验签名的应用包' };
  }
  try {
    await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', stagedAppPath], { timeout: 30_000 });
    const info = await execFileAsync('/usr/bin/codesign', ['-dv', '--verbose=4', stagedAppPath], { timeout: 15_000 });
    const output = `${String(info.stderr ?? '')}\n${String(info.stdout ?? '')}`;
    const match = /^TeamIdentifier=(.+)$/m.exec(output);
    const actualTeam = match?.[1]?.trim() ?? '';
    if (!actualTeam || actualTeam === 'not set') {
      return { ok: false, reason: '解压后的应用包缺少有效 TeamIdentifier，已拒绝安装' };
    }
    if (actualTeam !== requiredTeam) {
      return {
        ok: false,
        reason: `解压后的应用包 TeamIdentifier 不符：期望 ${requiredTeam}，实际 ${actualTeam}`,
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `解压后的应用包签名复验失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function verifyExpectedZipSha256(
  zipPath: string,
  expectedSha256: string,
): { ok: true } | { ok: false; reason: string } {
  const normalized = expectedSha256.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    return { ok: false, reason: '更新包预期 SHA-256 摘要格式非法，已拒绝解压安装' };
  }
  const actual = createHash('sha256').update(readFileSync(zipPath)).digest('hex').toLowerCase();
  if (actual !== normalized) {
    return { ok: false, reason: `更新包 SHA-256 复验失败：期望 ${normalized}，实际 ${actual}` };
  }
  return { ok: true };
}

function findStagedAppBundle(stagingDir: string, preferredName: string): string | undefined {
  const entries = readdirSync(stagingDir, { withFileTypes: true });
  const appDirs = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'));
  const exact = appDirs.find((entry) => entry.name === preferredName);
  const picked = exact ?? appDirs[0];
  return picked ? path.join(stagingDir, picked.name) : undefined;
}

function cleanupStagingQuietly(stagingDir: string): void {
  try {
    rmSync(stagingDir, { recursive: true, force: true });
  } catch (error) {
    if (!ignoreExpectedCleanupError(error, 'enoent', { context: 'app-install-mac.cleanupStaging' })) {
      console.warn('[app-install-mac] 清理暂存目录失败:', error instanceof Error ? error.message : String(error));
    }
  }
}

/**
 * 在目标 `.app` 同级父目录完成解压、属性剥离、同卷校验、写入 `pending-update.json`
 * 并脱离进程组启动 `/bin/sh` 原子替换脚本。
 */
export async function prepareAndLaunchMacAtomicUpdate(
  options: LaunchMacAtomicUpdateOptions,
): Promise<LaunchMacAtomicUpdateResult> {
  const eligibility = evaluateAutoReplaceEligibility({
    platform: options.platform,
    isPackaged: options.isPackaged,
    execPath: options.execPath,
    appBundlePath: options.appBundlePath,
    targetVersion: options.targetVersion,
    targetTag: options.targetTag,
    channel: options.channel,
    verifiedTeamId: options.verifiedTeamId,
    requireVerifiedSignature: options.requireVerifiedSignature,
    checkParentWritable: options.checkParentWritable,
  });
  if (!eligibility.canAutoReplaceApp || !eligibility.appBundlePath || !eligibility.parentDir) {
    return { ok: false, fallbackReason: eligibility.fallbackReason ?? '当前环境不支持自动就地替换更新' };
  }

  if (!existsSync(options.zipPath)) {
    return { ok: false, fallbackReason: `未找到已下载的更新包：${options.zipPath}` };
  }

  if (options.expectedSha256 !== undefined) {
    const hashCheck = verifyExpectedZipSha256(options.zipPath, options.expectedSha256);
    if (!hashCheck.ok) {
      return { ok: false, fallbackReason: hashCheck.reason };
    }
  }

  const targetAppPath = eligibility.appBundlePath;
  const parentDir = eligibility.parentDir;
  const appBaseName = path.basename(targetAppPath);
  const ts = options.nowTs ?? Date.now();
  const nonce = randomBytes(4).toString('hex');
  const stagingDir = path.join(parentDir, `.warren-update-staging-${ts}-${nonce}`);
  const backupAppPath = path.join(parentDir, `.${appBaseName}.old-${ts}`);
  const extractZip = options.extractZip ?? defaultExtractZip;
  const stripQuarantine = options.stripQuarantine ?? defaultStripQuarantine;
  const verifyStagedApp = options.verifyStagedApp ?? defaultVerifyStagedApp;
  let pendingWritten = false;

  try {
    mkdirSync(stagingDir, { mode: 0o700 });
    await extractZip(options.zipPath, stagingDir);

    const stagedAppPath = findStagedAppBundle(stagingDir, appBaseName);
    if (!stagedAppPath) {
      cleanupStagingQuietly(stagingDir);
      return { ok: false, fallbackReason: '更新包内未找到有效的 .app 应用目录，已退化为手动替换' };
    }

    await stripQuarantine(stagedAppPath);

    const infoPlist = path.join(stagedAppPath, 'Contents', 'Info.plist');
    if (!existsSync(infoPlist)) {
      cleanupStagingQuietly(stagingDir);
      return { ok: false, fallbackReason: '解压后的应用缺少 Contents/Info.plist，已退化为手动替换' };
    }

    const sigCheck = await verifyStagedApp(stagedAppPath, options.verifiedTeamId ?? '');
    if (!sigCheck.ok) {
      cleanupStagingQuietly(stagingDir);
      return { ok: false, fallbackReason: sigCheck.reason };
    }

    const parentDev = statSync(parentDir).dev;
    const stagedDev = statSync(stagedAppPath).dev;
    if (parentDev !== stagedDev) {
      cleanupStagingQuietly(stagingDir);
      return { ok: false, fallbackReason: '暂存目录与目标应用不在同一文件系统卷，已退化为手动替换' };
    }

    writePendingUpdate(options.homeDir, {
      fromVersion: options.fromVersion,
      targetVersion: options.targetVersion,
      targetAppPath,
      backupAppPath,
      stagingDir,
      createdAt: new Date(ts).toISOString(),
    });
    pendingWritten = true;

    const scriptPath = path.join(stagingDir, 'apply-update.sh');
    writeFileSync(scriptPath, buildAtomicReplaceScript(), { encoding: 'utf8', mode: 0o700 });

    const waitSecs = Math.min(MAX_WAIT_SECS_CAP, Math.max(1, Math.floor(options.waitMaxSecs ?? DEFAULT_WAIT_MAX_SECS)));
    const oldPid = options.oldPid ?? process.pid;
    const child = spawn('/bin/sh', [scriptPath], {
      detached: true,
      stdio: 'ignore',
      env: {
        PATH: options.pathEnv ?? '/usr/bin:/bin:/usr/sbin:/sbin',
        WARREN_OLD_PID: String(oldPid),
        WARREN_TARGET_APP: targetAppPath,
        WARREN_STAGED_APP: stagedAppPath,
        WARREN_BACKUP_APP: backupAppPath,
        WARREN_STAGING_DIR: stagingDir,
        WARREN_WAIT_MAX_SECS: String(waitSecs),
        ...(options.skipRelaunch ? { WARREN_SKIP_RELAUNCH: '1' } : {}),
      },
    });
    child.unref();

    return {
      ok: true,
      appBundlePath: targetAppPath,
      stagingDir,
      stagedAppPath,
      backupAppPath,
      scriptPath,
      pid: child.pid,
    };
  } catch (error) {
    if (pendingWritten) {
      clearPendingUpdate(options.homeDir);
    }
    cleanupStagingQuietly(stagingDir);
    return {
      ok: false,
      fallbackReason: `准备就地更新失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
