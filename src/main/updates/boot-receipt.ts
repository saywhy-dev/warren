/**
 * 更新重启验真回执与防死循环拦截状态（纯 Node，零顶层运行时 `import electron`）。
 *
 * - 安装替换前写入 `<WARREN_HOME>/pending-update.json`；
 * - 冷启动时对比 `currentVersion` 与 `pending.targetVersion`：
 *   - 匹配：记录成功回执供 UI 展示「已成功更新至 vX.Y.Z」，安全清理同级父目录下的 `backupAppPath` 与 `pending-update.json`；
 *   - 不匹配：记录失败回执并写入 `blockedVersion`，阻止后台自动更新对同一失败版本陷入下载-重启死循环
 *     （用户手动点击检查更新可清除 `blockedVersion`）。
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import type { AppUpdateBootReceipt } from '../../shared/types/settings.ts';

export interface PendingUpdateRecord {
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly targetAppPath: string;
  readonly backupAppPath: string;
  readonly stagingDir?: string;
  readonly createdAt: string;
}

export interface UpdateBootState {
  readonly blockedVersion?: string;
  readonly lastReceipt?: AppUpdateBootReceipt;
}

export interface ReconcileBootUpdateOptions {
  readonly homeDir: string;
  readonly currentVersion: string;
  /** 打包态传入当前运行 `.app` 包路径，强制校验待清理备份归属本应用。 */
  readonly currentAppBundlePath?: string;
  readonly nowIso?: string;
  readonly rmBackup?: (backupPath: string) => Promise<void>;
  readonly rmStaging?: (stagingDir: string) => Promise<void>;
}

export interface ReconcileBootUpdateResult {
  readonly receipt?: AppUpdateBootReceipt;
  readonly blockedVersion?: string;
  readonly cleanedBackup?: boolean;
  readonly cleanupError?: string;
}

export function pendingUpdatePath(homeDir: string): string {
  return path.join(homeDir, 'pending-update.json');
}

function updateStatePath(homeDir: string): string {
  return path.join(homeDir, 'update-state.json');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readJsonOrNull(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    return asRecord(JSON.parse(readFileSync(filePath, 'utf8')));
  } catch (error) {
    console.warn(`[boot-receipt] 解析 ${filePath} 失败:`, error instanceof Error ? error.message : error);
    return null;
  }
}

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasParentTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).includes('..');
}

function tryRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch (error) {
    if (!ignoreExpectedCleanupError(error, 'enoent', { context: 'boot-receipt.realpath' })) {
      console.warn('[boot-receipt] realpath 失败:', targetPath, error instanceof Error ? error.message : String(error));
    }
    return null;
  }
}

type SafeCleanupResolution =
  | { readonly status: 'ok'; readonly canonicalPath: string }
  | { readonly status: 'absent' }
  | { readonly status: 'rejected'; readonly reason: string };

function resolveSafeSiblingCleanupPath(params: {
  rawCandidatePath: string;
  targetAppPath: string;
  currentAppBundlePath?: string;
  label: string;
  validateBaseName: (baseName: string, targetBaseName: string) => boolean;
}): SafeCleanupResolution {
  const { rawCandidatePath, targetAppPath, currentAppBundlePath, label, validateBaseName } = params;
  if (!rawCandidatePath || !targetAppPath) {
    return { status: 'rejected', reason: `${label}路径为空` };
  }
  if (!path.isAbsolute(rawCandidatePath) || !path.isAbsolute(targetAppPath)) {
    return { status: 'rejected', reason: `${label}或目标应用路径非绝对路径` };
  }
  if (hasParentTraversalSegment(rawCandidatePath) || hasParentTraversalSegment(targetAppPath)) {
    return { status: 'rejected', reason: `${label}或目标应用路径包含非法 .. 段` };
  }
  const normalizedCandidate = path.normalize(rawCandidatePath);
  const normalizedTarget = path.normalize(targetAppPath);
  if (normalizedCandidate === '/' || normalizedTarget === '/' || normalizedCandidate === normalizedTarget) {
    return { status: 'rejected', reason: `${label}路径非法或与目标应用相同` };
  }
  const targetBase = path.basename(normalizedTarget);
  if (!targetBase.endsWith('.app')) {
    return { status: 'rejected', reason: '目标应用路径不是 .app 包' };
  }
  const candidateBase = path.basename(normalizedCandidate);
  if (!validateBaseName(candidateBase, targetBase)) {
    return { status: 'rejected', reason: `${label}命名不符合安全规则: ${candidateBase}` };
  }

  const realTargetParent = tryRealpath(path.dirname(normalizedTarget));
  const realCandidateParent = tryRealpath(path.dirname(normalizedCandidate));
  if (!realTargetParent || !realCandidateParent || realCandidateParent !== realTargetParent) {
    return { status: 'rejected', reason: `${label}真实父目录与目标应用不一致` };
  }

  if (currentAppBundlePath !== undefined) {
    if (!path.isAbsolute(currentAppBundlePath) || hasParentTraversalSegment(currentAppBundlePath)) {
      return { status: 'rejected', reason: '当前运行应用路径非法' };
    }
    const realTargetApp = tryRealpath(normalizedTarget);
    const realCurrentApp = tryRealpath(path.normalize(currentAppBundlePath));
    if (!realTargetApp || !realCurrentApp || realTargetApp !== realCurrentApp) {
      return { status: 'rejected', reason: '待清理备份所属应用与当前运行应用不匹配' };
    }
  }

  const canonicalPath = path.join(realTargetParent, candidateBase);
  try {
    const stat = lstatSync(canonicalPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { status: 'rejected', reason: `${label}目标为符号链接或非目录` };
    }
    return { status: 'ok', canonicalPath };
  } catch (error) {
    if (ignoreExpectedCleanupError(error, 'enoent', { context: `boot-receipt.lstat:${label}` })) {
      return { status: 'absent' };
    }
    return {
      status: 'rejected',
      reason: `校验${label}状态失败: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function isBackupBaseNameValid(backupBase: string, targetBase: string): boolean {
  const allowedPattern = new RegExp(`^\\.?${escapeRegExp(targetBase)}\\.old(?:-\\d+)?$`);
  return allowedPattern.test(backupBase);
}

function isStagingBaseNameValid(stagingBase: string): boolean {
  return /^\.warren-update-staging-[A-Za-z0-9._-]+$/.test(stagingBase);
}

/**
 * 校验备份路径是否安全可删：
 * 拒绝任何相对路径、`..` 路径段、符号链接（含悬空软链）、非同真实父目录路径以及命名不符项；
 * 若传入 `currentAppBundlePath`，额外强制校验 `realpathSync(targetAppPath) === realpathSync(currentAppBundlePath)`。
 */
export function isSafeBackupAppPath(
  backupAppPath: string,
  targetAppPath: string,
  currentAppBundlePath?: string,
): boolean {
  const resolved = resolveSafeSiblingCleanupPath({
    rawCandidatePath: backupAppPath,
    targetAppPath,
    currentAppBundlePath,
    label: '备份路径',
    validateBaseName: isBackupBaseNameValid,
  });
  return resolved.status === 'ok';
}

export function writePendingUpdate(homeDir: string, record: PendingUpdateRecord): void {
  writeJson(pendingUpdatePath(homeDir), record);
}

export function readPendingUpdate(homeDir: string): PendingUpdateRecord | null {
  const parsed = readJsonOrNull(pendingUpdatePath(homeDir));
  if (!parsed) return null;
  const fromVersion = typeof parsed.fromVersion === 'string' ? parsed.fromVersion.trim() : '';
  const targetVersion = typeof parsed.targetVersion === 'string' ? parsed.targetVersion.trim() : '';
  const targetAppPath = typeof parsed.targetAppPath === 'string' ? parsed.targetAppPath.trim() : '';
  const backupAppPath = typeof parsed.backupAppPath === 'string' ? parsed.backupAppPath.trim() : '';
  const createdAt = typeof parsed.createdAt === 'string' ? parsed.createdAt.trim() : '';
  if (!fromVersion || !targetVersion || !targetAppPath || !backupAppPath) return null;
  const stagingDir =
    typeof parsed.stagingDir === 'string' && parsed.stagingDir.trim() ? parsed.stagingDir.trim() : undefined;
  return {
    fromVersion,
    targetVersion,
    targetAppPath,
    backupAppPath,
    ...(stagingDir ? { stagingDir } : {}),
    createdAt,
  };
}

export function clearPendingUpdate(homeDir: string): void {
  const file = pendingUpdatePath(homeDir);
  if (existsSync(file)) {
    rmSync(file, { force: true });
  }
}

export function readUpdateBootState(homeDir: string): UpdateBootState {
  const parsed = readJsonOrNull(updateStatePath(homeDir));
  if (!parsed) return {};
  const blockedVersion =
    typeof parsed.blockedVersion === 'string' && parsed.blockedVersion.trim()
      ? parsed.blockedVersion.trim()
      : undefined;
  const rawReceipt = asRecord(parsed.lastReceipt);
  let lastReceipt: AppUpdateBootReceipt | undefined;
  if (
    rawReceipt &&
    (rawReceipt.status === 'updated' || rawReceipt.status === 'failed') &&
    typeof rawReceipt.fromVersion === 'string' &&
    typeof rawReceipt.targetVersion === 'string' &&
    typeof rawReceipt.currentVersion === 'string' &&
    typeof rawReceipt.recordedAt === 'string' &&
    typeof rawReceipt.message === 'string'
  ) {
    lastReceipt = {
      status: rawReceipt.status,
      fromVersion: rawReceipt.fromVersion,
      targetVersion: rawReceipt.targetVersion,
      currentVersion: rawReceipt.currentVersion,
      recordedAt: rawReceipt.recordedAt,
      message: rawReceipt.message,
      ...(typeof rawReceipt.blockedVersion === 'string' && rawReceipt.blockedVersion
        ? { blockedVersion: rawReceipt.blockedVersion }
        : {}),
    };
  }
  return {
    ...(blockedVersion ? { blockedVersion } : {}),
    ...(lastReceipt ? { lastReceipt } : {}),
  };
}

function writeUpdateBootState(homeDir: string, state: UpdateBootState): void {
  writeJson(updateStatePath(homeDir), state);
}

/** 清除被拦截的失败版本（通常在用户手动点击「检查更新」时调用）。 */
export function clearBlockedVersion(homeDir: string): UpdateBootState {
  const current = readUpdateBootState(homeDir);
  if (!current.blockedVersion) return current;
  const next: UpdateBootState = current.lastReceipt ? { lastReceipt: current.lastReceipt } : {};
  writeUpdateBootState(homeDir, next);
  return next;
}

async function cleanupAfterSuccessfulUpdate(
  pending: PendingUpdateRecord,
  options: ReconcileBootUpdateOptions,
): Promise<{ cleanedBackup: boolean; cleanupError?: string }> {
  const errors: string[] = [];
  let cleanedBackup = false;
  const rmBackup = options.rmBackup ?? ((target) => rm(target, { recursive: true, force: true }));
  const rmStaging = options.rmStaging ?? ((target) => rm(target, { recursive: true, force: true }));

  const backupResolution = resolveSafeSiblingCleanupPath({
    rawCandidatePath: pending.backupAppPath,
    targetAppPath: pending.targetAppPath,
    currentAppBundlePath: options.currentAppBundlePath,
    label: '备份路径',
    validateBaseName: isBackupBaseNameValid,
  });
  if (backupResolution.status === 'ok') {
    try {
      await rmBackup(backupResolution.canonicalPath);
      cleanedBackup = true;
    } catch (error) {
      if (!ignoreExpectedCleanupError(error, 'enoent', { context: 'boot-receipt.rmBackup' })) {
        errors.push(`清理旧版本备份失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } else if (backupResolution.status === 'rejected') {
    errors.push(`拒绝清理不安全的备份路径: ${backupResolution.reason}`);
  }

  if (pending.stagingDir) {
    const stagingResolution = resolveSafeSiblingCleanupPath({
      rawCandidatePath: pending.stagingDir,
      targetAppPath: pending.targetAppPath,
      currentAppBundlePath: options.currentAppBundlePath,
      label: '暂存目录',
      validateBaseName: isStagingBaseNameValid,
    });
    if (stagingResolution.status === 'ok') {
      try {
        await rmStaging(stagingResolution.canonicalPath);
      } catch (error) {
        if (!ignoreExpectedCleanupError(error, 'enoent', { context: 'boot-receipt.rmStaging' })) {
          errors.push(`清理暂存目录失败: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else if (stagingResolution.status === 'rejected') {
      errors.push(`拒绝清理不安全的暂存目录: ${stagingResolution.reason}`);
    }
  }

  return errors.length > 0 ? { cleanedBackup, cleanupError: errors.join('；') } : { cleanedBackup };
}

/**
 * 冷启动核验 `<WARREN_HOME>/pending-update.json`：
 * 无论成功或失败均删除 `pending-update.json`，并持久化结果至 `update-state.json`。
 */
export async function reconcilePendingUpdateOnBoot(
  options: ReconcileBootUpdateOptions,
): Promise<ReconcileBootUpdateResult> {
  const pendingFile = pendingUpdatePath(options.homeDir);
  if (!existsSync(pendingFile)) {
    const existing = readUpdateBootState(options.homeDir);
    return {
      ...(existing.lastReceipt ? { receipt: existing.lastReceipt } : {}),
      ...(existing.blockedVersion ? { blockedVersion: existing.blockedVersion } : {}),
    };
  }

  const pending = readPendingUpdate(options.homeDir);
  if (!pending) {
    console.warn('[boot-receipt] pending-update.json 格式无效，已清理');
    clearPendingUpdate(options.homeDir);
    const existing = readUpdateBootState(options.homeDir);
    return {
      ...(existing.lastReceipt ? { receipt: existing.lastReceipt } : {}),
      ...(existing.blockedVersion ? { blockedVersion: existing.blockedVersion } : {}),
    };
  }

  const recordedAt = options.nowIso ?? new Date().toISOString();
  const currentVersion = options.currentVersion.trim();

  if (currentVersion === pending.targetVersion) {
    const receipt: AppUpdateBootReceipt = {
      status: 'updated',
      fromVersion: pending.fromVersion,
      targetVersion: pending.targetVersion,
      currentVersion,
      recordedAt,
      message: `已成功更新至 v${pending.targetVersion}`,
    };
    writeUpdateBootState(options.homeDir, { lastReceipt: receipt });
    clearPendingUpdate(options.homeDir);
    const cleanup = await cleanupAfterSuccessfulUpdate(pending, options);
    return {
      receipt,
      cleanedBackup: cleanup.cleanedBackup,
      ...(cleanup.cleanupError ? { cleanupError: cleanup.cleanupError } : {}),
    };
  }

  const receipt: AppUpdateBootReceipt = {
    status: 'failed',
    fromVersion: pending.fromVersion,
    targetVersion: pending.targetVersion,
    currentVersion,
    recordedAt,
    blockedVersion: pending.targetVersion,
    message: `更新至 v${pending.targetVersion} 未生效（当前仍为 v${currentVersion}），已阻止自动重复安装该版本`,
  };
  writeUpdateBootState(options.homeDir, { blockedVersion: pending.targetVersion, lastReceipt: receipt });
  clearPendingUpdate(options.homeDir);
  return {
    receipt,
    blockedVersion: pending.targetVersion,
  };
}
