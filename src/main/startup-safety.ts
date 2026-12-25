/**
 * 启动安全模式、宿主连续启动崩溃哨兵与单插件崩溃熔断器（纯 Node，零顶层运行时 `import electron`）。
 *
 * - 安全模式支持三种显式触发：`--safe-mode` 参数、`WARREN_SAFE_MODE=1` 环境变量、`<WARREN_HOME>/safe-mode.json`；
 * - 宿主启动哨兵 `<WARREN_HOME>/boot-sentinel.json`：启动早期递增 `consecutiveUnreadyBoots`，
 *   主窗 ready 稳定 5s 后清零；若启动前已 `>= 2` 次未就绪，自动进入安全模式（`boot-crash-loop`）；
 * - 单插件崩溃熔断器：单插件激活后 10s 窗口内连续崩溃 `>= 2` 次即自动熔断停用并停止重连；
 * - 安全模式**绝不修改** SQLite `plugins.enabled` 列，退出安全模式重启即可原样恢复用户配置。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SafeModeStatus } from '../shared/types.ts';

const DEFAULT_BOOT_CRASH_THRESHOLD = 2;
const DEFAULT_BOOT_STABILITY_MS = 5_000;
const DEFAULT_PLUGIN_CRASH_WINDOW_MS = 10_000;
const DEFAULT_PLUGIN_CRASH_THRESHOLD = 2;

export interface SafeModeFlagFile {
  enabled: boolean;
  reason?: string;
  updatedAt: string;
}

export interface BootSentinelRecord {
  consecutiveUnreadyBoots: number;
  lastAttemptAt: string;
  lastReadyAt?: string;
}

export interface StartupSafetyEvaluation extends SafeModeStatus {
  sentinel: BootSentinelRecord;
}

function safeModeFilePath(homeDir: string): string {
  return path.join(homeDir, 'safe-mode.json');
}

function bootSentinelFilePath(homeDir: string): string {
  return path.join(homeDir, 'boot-sentinel.json');
}

function readJsonOrNull(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch (error) {
    console.warn(`[startup-safety] 解析 ${filePath} 失败:`, error instanceof Error ? error.message : error);
    return null;
  }
}

function readSafeModeFlag(homeDir: string): SafeModeFlagFile | null {
  const parsed = readJsonOrNull(safeModeFilePath(homeDir));
  if (!parsed) return null;
  return {
    enabled: parsed.enabled === true,
    ...(typeof parsed.reason === 'string' && parsed.reason ? { reason: parsed.reason } : {}),
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
  };
}

export function writeSafeModeFlag(homeDir: string, enabled: boolean, reason?: string): SafeModeFlagFile {
  mkdirSync(homeDir, { recursive: true });
  const record: SafeModeFlagFile = {
    enabled,
    ...(reason ? { reason } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(safeModeFilePath(homeDir), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return record;
}

export function clearSafeModeFlag(homeDir: string): void {
  const file = safeModeFilePath(homeDir);
  if (existsSync(file)) rmSync(file, { force: true });
}

export function readBootSentinel(homeDir: string): BootSentinelRecord {
  const parsed = readJsonOrNull(bootSentinelFilePath(homeDir));
  const rawCount = parsed?.consecutiveUnreadyBoots;
  const count = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  return {
    consecutiveUnreadyBoots: count,
    lastAttemptAt: typeof parsed?.lastAttemptAt === 'string' ? parsed.lastAttemptAt : '',
    ...(typeof parsed?.lastReadyAt === 'string' && parsed.lastReadyAt ? { lastReadyAt: parsed.lastReadyAt } : {}),
  };
}

function writeBootSentinel(homeDir: string, record: BootSentinelRecord): BootSentinelRecord {
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(bootSentinelFilePath(homeDir), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return record;
}

/** 宿主启动早期调用：递增未完成稳定就绪的启动计数并返回最新哨兵记录。 */
function recordBootAttempt(homeDir: string, nowIso = new Date().toISOString()): BootSentinelRecord {
  const prev = readBootSentinel(homeDir);
  return writeBootSentinel(homeDir, {
    consecutiveUnreadyBoots: prev.consecutiveUnreadyBoots + 1,
    lastAttemptAt: nowIso,
    ...(prev.lastReadyAt ? { lastReadyAt: prev.lastReadyAt } : {}),
  });
}

/** 主窗 ready 稳定后清零未就绪启动计数。 */
export function markBootStable(homeDir: string, nowIso = new Date().toISOString()): BootSentinelRecord {
  return writeBootSentinel(homeDir, {
    consecutiveUnreadyBoots: 0,
    lastAttemptAt: nowIso,
    lastReadyAt: nowIso,
  });
}

/**
 * 评估本次启动是否应进入安全模式。
 * 应在 `recordBootAttempt` 之前调用（或由 `options.recordAttempt: true` 先读旧值再递增）。
 */
export function evaluateStartupSafety(options: {
  homeDir: string;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  crashThreshold?: number;
  recordAttempt?: boolean;
  nowIso?: string;
}): StartupSafetyEvaluation {
  const argv = options.argv ?? process.argv;
  const env = options.env ?? process.env;
  const threshold = options.crashThreshold ?? DEFAULT_BOOT_CRASH_THRESHOLD;
  const previousSentinel = readBootSentinel(options.homeDir);
  const sentinel = options.recordAttempt ? recordBootAttempt(options.homeDir, options.nowIso) : previousSentinel;

  if (argv.includes('--safe-mode')) {
    return {
      active: true,
      reason: 'cli',
      consecutiveUnreadyBoots: previousSentinel.consecutiveUnreadyBoots,
      detail: '通过 --safe-mode 参数进入安全模式（已跳过插件激活，未改动启用配置）',
      sentinel,
    };
  }
  if (env.WARREN_SAFE_MODE === '1') {
    return {
      active: true,
      reason: 'env',
      consecutiveUnreadyBoots: previousSentinel.consecutiveUnreadyBoots,
      detail: '通过 WARREN_SAFE_MODE=1 进入安全模式（已跳过插件激活，未改动启用配置）',
      sentinel,
    };
  }
  const flag = readSafeModeFlag(options.homeDir);
  if (flag?.enabled) {
    return {
      active: true,
      reason: 'flag-file',
      consecutiveUnreadyBoots: previousSentinel.consecutiveUnreadyBoots,
      detail: flag.reason
        ? `安全模式标记生效（${flag.reason}），已跳过插件激活且未改动启用配置`
        : 'safe-mode.json 标记生效，已跳过插件激活且未改动启用配置',
      sentinel,
    };
  }
  if (previousSentinel.consecutiveUnreadyBoots >= threshold) {
    return {
      active: true,
      reason: 'boot-crash-loop',
      consecutiveUnreadyBoots: previousSentinel.consecutiveUnreadyBoots,
      detail: `检测到连续 ${previousSentinel.consecutiveUnreadyBoots} 次启动未稳定就绪，已自动进入安全模式（未改动插件启用配置）`,
      sentinel,
    };
  }
  return {
    active: false,
    consecutiveUnreadyBoots: previousSentinel.consecutiveUnreadyBoots,
    sentinel,
  };
}

/** 创建主窗稳定观察定时器：满 `delayMs` 未崩溃则清零 `boot-sentinel.json`。 */
export function createBootStabilityTimer(options: {
  homeDir: string;
  delayMs?: number;
  onStable?: (record: BootSentinelRecord) => void;
}): { cancel: () => void } {
  const delayMs = options.delayMs ?? DEFAULT_BOOT_STABILITY_MS;
  const timer = setTimeout(() => {
    try {
      const record = markBootStable(options.homeDir);
      options.onStable?.(record);
    } catch (error) {
      console.warn('[startup-safety] 标记启动稳定失败:', error instanceof Error ? error.message : error);
    }
  }, delayMs);
  timer.unref();
  return {
    cancel: () => clearTimeout(timer),
  };
}

/** 单插件崩溃熔断器：在 `windowMs` 内连续崩溃 `>= threshold` 次即触发自动停用。 */
export class PluginCrashBreaker {
  #windowMs: number;
  #threshold: number;
  #events = new Map<string, number[]>();

  constructor(options: { windowMs?: number; threshold?: number } = {}) {
    this.#windowMs = options.windowMs ?? DEFAULT_PLUGIN_CRASH_WINDOW_MS;
    this.#threshold = options.threshold ?? DEFAULT_PLUGIN_CRASH_THRESHOLD;
  }

  recordCrash(
    pluginId: string,
    startedAt: number,
    now = Date.now(),
  ): { trip: boolean; count: number; reason?: string } {
    const livedMs = Math.max(0, now - startedAt);
    if (livedMs > this.#windowMs) {
      // 存活超过观察窗：视为偶发崩溃，重新计数
      this.#events.set(pluginId, [now]);
      return { trip: false, count: 1 };
    }
    const cutoff = now - this.#windowMs;
    const recent = (this.#events.get(pluginId) ?? []).filter((ts) => ts >= cutoff);
    recent.push(now);
    this.#events.set(pluginId, recent);
    if (recent.length >= this.#threshold) {
      return {
        trip: true,
        count: recent.length,
        reason: `在 ${Math.round(this.#windowMs / 1000)}s 观察窗内连续崩溃 ${recent.length} 次，已自动熔断停用`,
      };
    }
    return { trip: false, count: recent.length };
  }

  reset(pluginId: string): void {
    this.#events.delete(pluginId);
  }
}
