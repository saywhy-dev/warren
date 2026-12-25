/**
 * 插件升级 `data.db` APFS CoW 安全快照与 3s 健康观察窗双回滚协作者（纯 Node，零 electron import）。
 *
 * 铁律：
 * - 升级前先检查 `existsSync(dataDbPath)`：不存在则**严禁**打开 `DatabaseSync`（避免凭空创建空库！）；
 * - 存在时用临时 `DatabaseSync` 执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并立即 `close()`；
 * - macOS 上优先 `cp -cRp`（APFS CoW 克隆），失败自动回退 `cp -Rp`；
 * - 观察窗内异常退出/激活失败时：① 必须第一步 `await lifecycle.disable(id, 'error')` 释放 `#pluginDb` 句柄
 *   ② 彻底清空目标 `plugin-data/<id>`（尤其新版本残留 `-wal` / `-shm`）③ 原子恢复快照与旧代码。
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_UPGRADE_HEALTH_WINDOW_MS = 3_000;
const HEALTH_POLL_INTERVAL_MS = 50;

export interface PluginDataSnapshot {
  readonly pluginId: string;
  readonly dataDir: string;
  readonly hasData: boolean;
  readonly snapshotDir?: string;
  readonly method?: 'apfs-cow' | 'copy';
}

function isDirNonEmpty(dir: string): Promise<boolean> {
  return readdir(dir)
    .then((entries) => entries.length > 0)
    .catch((error: unknown) => {
      ignoreExpectedCleanupError(error, 'enoent', { context: `snapshot:readdir:${dir}` });
      return false;
    });
}

async function copyDirWithCowFallback(srcDir: string, dstDir: string): Promise<'apfs-cow' | 'copy'> {
  await mkdir(path.dirname(dstDir), { recursive: true });
  await rm(dstDir, { recursive: true, force: true });
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('/bin/cp', ['-cRp', srcDir, dstDir]);
      return 'apfs-cow';
    } catch (error) {
      console.warn(
        `[plugins:snapshot] APFS clone (-cRp) failed, falling back to -Rp:`,
        error instanceof Error ? error.message : error,
      );
      await rm(dstDir, { recursive: true, force: true });
    }
  }
  await execFileAsync('cp', ['-Rp', srcDir, dstDir]);
  return 'copy';
}

/**
 * 为插件独立数据目录 `plugin-data/<id>` 创建升级前安全快照。
 * 若 `data.db` 不存在，绝不调用 `new DatabaseSync(...)`。
 */
export async function createPluginDataSnapshot(
  pluginId: string,
  pluginDataDir: string,
  snapshotRoot: string,
): Promise<PluginDataSnapshot> {
  const dataDbPath = path.join(pluginDataDir, 'data.db');
  const hasDb = existsSync(dataDbPath);
  const hasDirContent = existsSync(pluginDataDir) ? await isDirNonEmpty(pluginDataDir) : false;

  if (!hasDb && !hasDirContent) {
    return { pluginId, dataDir: pluginDataDir, hasData: false };
  }

  if (hasDb) {
    const tmpDb = new DatabaseSync(dataDbPath);
    try {
      tmpDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      tmpDb.close();
    }
  }

  const snapshotDir = path.join(
    snapshotRoot,
    `${pluginId}-data-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  const method = await copyDirWithCowFallback(pluginDataDir, snapshotDir);
  return {
    pluginId,
    dataDir: pluginDataDir,
    hasData: true,
    snapshotDir,
    method,
  };
}

/**
 * 清空目标 `plugin-data/<id>`（彻底清除新版本残留 `data.db-wal` / `data.db-shm`），
 * 并将备份数据快照恢复回位。调用前**必须**已确认 `lifecycle.disable` 关闭了 `#pluginDb` 句柄！
 */
export async function restorePluginDataSnapshot(snapshot: PluginDataSnapshot): Promise<void> {
  if (existsSync(snapshot.dataDir)) {
    await rm(snapshot.dataDir, { recursive: true, force: true });
  }
  if (!snapshot.hasData || !snapshot.snapshotDir || !existsSync(snapshot.snapshotDir)) {
    return;
  }
  await copyDirWithCowFallback(snapshot.snapshotDir, snapshot.dataDir);
}

export async function cleanupPluginDataSnapshot(snapshot: PluginDataSnapshot | undefined): Promise<void> {
  if (!snapshot?.snapshotDir) return;
  await rm(snapshot.snapshotDir, { recursive: true, force: true }).catch((error: unknown) => {
    ignoreExpectedCleanupError(error, 'enoent', { context: `snapshot:cleanup:${snapshot.snapshotDir}` });
  });
}

export interface UpgradeHealthWatchOptions {
  windowMs?: number;
  pollIntervalMs?: number;
  isHealthy: () => boolean;
  onHealthy: () => Promise<void> | void;
  onUnhealthy: () => Promise<void> | void;
}

/**
 * 升级激活后的健康观察窗（默认 3,000ms，单测可注入短窗口如 80ms）。
 * 观察窗内一旦 `isHealthy()` 为 false，立即触发 `onUnhealthy()`；
 * 若全程健康存活，期满触发 `onHealthy()` 清理快照。
 */
export function startUpgradeHealthWatch(options: UpgradeHealthWatchOptions): {
  promise: Promise<'healthy' | 'rolled-back'>;
  cancel: () => void;
} {
  const windowMs = options.windowMs ?? DEFAULT_UPGRADE_HEALTH_WINDOW_MS;
  const pollMs = Math.max(10, Math.min(options.pollIntervalMs ?? HEALTH_POLL_INTERVAL_MS, windowMs));
  const deadline = Date.now() + windowMs;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  let resolveWatch: ((outcome: 'healthy' | 'rolled-back') => void) | undefined;

  const finish = (outcome: 'healthy' | 'rolled-back') => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    const resolve = resolveWatch;
    resolveWatch = undefined;
    resolve?.(outcome);
  };

  const promise = new Promise<'healthy' | 'rolled-back'>((resolve) => {
    resolveWatch = resolve;

    const tick = () => {
      if (cancelled) {
        finish('healthy');
        return;
      }
      if (!options.isHealthy()) {
        void Promise.resolve(options.onUnhealthy())
          .catch((error) => {
            console.warn(
              '[plugins:snapshot] onUnhealthy rollback failed:',
              error instanceof Error ? error.message : error,
            );
          })
          .finally(() => finish('rolled-back'));
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        void Promise.resolve(options.onHealthy())
          .catch((error) => {
            console.warn(
              '[plugins:snapshot] onHealthy cleanup failed:',
              error instanceof Error ? error.message : error,
            );
          })
          .finally(() => finish('healthy'));
        return;
      }
      timer = setTimeout(tick, Math.min(pollMs, remaining));
      timer.unref();
    };

    timer = setTimeout(tick, Math.min(pollMs, windowMs));
    timer.unref();
  });

  return {
    promise,
    cancel: () => {
      cancelled = true;
      finish('healthy');
    },
  };
}
