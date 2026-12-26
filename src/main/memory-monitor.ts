/**
 * 实时内存采样与水位压力守卫（Electron 主进程适配器）。
 *
 * 融合 `app.getAppMetrics()`、`webContents.getOSProcessId()` 与 `PluginHost.pidOf()`，
 * 交给纯函数 `aggregateMemorySnapshot` 完成按 PID 去重归因；并在启用软水位时低频巡检，
 * 超限自动休眠可回收的后台环境并回收超时隐藏浮层。
 *
 * 注意：对 `electron` 仅使用 type-only import（运行时懒加载 `app`），
 * 以便 `node --test` 直接加载本模块做 macOS `vm_stat` 解析与压力边界单测。
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import type { BrowserWindow, ProcessMetric } from 'electron';
import type { MemorySnapshot } from '../shared/types.ts';
import { makeEvent } from './domain/environment.ts';
import {
  aggregateMemorySnapshot,
  pickPressureHibernations,
  type RawAppMetric,
  type RawPluginProcessInfo,
  type RawShellProcessInfo,
} from './domain/memory.ts';
import type { EnvironmentManager } from './environments.ts';
import type { PluginHost } from './plugins/host.ts';
import { collectDescendantPids, readProcessTable, type PsProcessEntry } from './plugins/process-table.ts';
import type { Store } from './store.ts';
import type { OverlayHost } from './ui/overlay-host.ts';
import type { PopoverHost } from './ui/popover-host.ts';
import type { TooltipHost } from './ui/tooltip-host.ts';

const execFileAsync = promisify(execFile);

const PRESSURE_SWEEP_MS = 30_000;
const PRESSURE_COOLDOWN_MS = 60_000;
const SHELL_IDLE_RECLAIM_MS = 3 * 60_000;
const SNAPSHOT_CACHE_TTL_MS = 2_500;
const VM_STAT_TIMEOUT_MS = 2_000;

export interface SystemMemoryReading {
  totalKb: number;
  freeKb: number;
  /** `freeKb` 是否来自可信的可用内存口径（macOS 上 `vm_stat` 失败退回 `os.freemem()` 时为 false）。 */
  accurate?: boolean;
}

/**
 * 解析 macOS `vm_stat` 输出，计算真实可回收/可用内存（KB）：
 * `Pages free + Pages inactive + Pages speculative + Pages purgeable`。
 * macOS 会把空余内存积极用作文件缓存（inactive/purgeable），`os.freemem()` 仅看 `Pages free`
 * 往往只有 1%–5%，直接拿它判水位会在 `softLimitMb === 0` 时永久触发红警。
 */
export function parseDarwinVmStatAvailableKb(stdout: string, systemTotalKb?: number): number | null {
  const pageSizeMatch = /page size of\s+(\d+)\s+bytes/i.exec(stdout);
  if (!pageSizeMatch) return null;
  const pageSize = Number(pageSizeMatch[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  const readPages = (label: string): number | null => {
    const match = new RegExp(`^${label}:\\s*(\\d+)`, 'im').exec(stdout);
    if (!match) return null;
    const count = Number(match[1]);
    return Number.isFinite(count) && count >= 0 ? count : null;
  };

  const free = readPages('Pages free');
  const inactive = readPages('Pages inactive');
  if (free === null && inactive === null) return null;
  const speculative = readPages('Pages speculative') ?? 0;
  const purgeable = readPages('Pages purgeable') ?? 0;

  const availableKb = Math.round(((free ?? 0) + (inactive ?? 0) + speculative + purgeable) * (pageSize / 1024));
  if (systemTotalKb !== undefined && systemTotalKb > 0) {
    return Math.max(0, Math.min(systemTotalKb, availableKb));
  }
  return Math.max(0, availableKb);
}

async function runDarwinVmStat(): Promise<string> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/vm_stat', [], {
      timeout: VM_STAT_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });
    return String(stdout);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      const { stdout } = await execFileAsync('vm_stat', [], {
        timeout: VM_STAT_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
      });
      return String(stdout);
    }
    throw error;
  }
}

/** 异步读取宿主机总内存与可用内存（KB）；macOS 优先异步 `vm_stat`，不阻塞主线程。 */
export async function readSystemMemoryKb(
  options: {
    platform?: NodeJS.Platform;
    runVmStat?: () => Promise<string>;
    totalmem?: () => number;
    freemem?: () => number;
  } = {},
): Promise<SystemMemoryReading> {
  const platform = options.platform ?? process.platform;
  const totalKb = Math.max(0, Math.round((options.totalmem ?? os.totalmem)() / 1024));
  const fallbackFreeKb = Math.max(0, Math.round((options.freemem ?? os.freemem)() / 1024));

  if (platform !== 'darwin') {
    return { totalKb, freeKb: fallbackFreeKb, accurate: true };
  }

  try {
    const stdout = await (options.runVmStat ?? runDarwinVmStat)();
    const availableKb = parseDarwinVmStatAvailableKb(stdout, totalKb);
    if (availableKb !== null) {
      return { totalKb, freeKb: availableKb, accurate: true };
    }
    console.warn('[memory-monitor] 无法解析 vm_stat 输出，退回 os.freemem()');
  } catch (error) {
    console.warn(
      '[memory-monitor] 调用 vm_stat 失败，退回 os.freemem():',
      error instanceof Error ? error.message : error,
    );
  }
  return { totalKb, freeKb: fallbackFreeKb, accurate: false };
}

export interface MemoryMonitorDeps {
  getWindow: () => BrowserWindow | undefined;
  getOverlayHost: () => OverlayHost | undefined;
  getPopoverHost: () => PopoverHost | undefined;
  getTooltipHost: () => TooltipHost | undefined;
  getManager: () => EnvironmentManager | undefined;
  getPlugins: () => PluginHost | undefined;
  store: Store;
  /** 可选注入：替代 Electron `app.getAppMetrics()`（供无 Electron 单测使用）。 */
  getAppMetrics?: () => ProcessMetric[] | Promise<ProcessMetric[]>;
  /** 可选注入：替代宿主机内存采集（供无 Electron 单测使用）。 */
  readSystemMemoryKb?: () => Promise<SystemMemoryReading>;
  /** 可选注入：替代 `/bin/ps -ax -o pid=,ppid=,uid=,rss=`（供单测验证 `PPID=1` 守护进程归因与去重）。 */
  readProcessTable?: () => Promise<PsProcessEntry[]>;
}

export class MemoryMonitor {
  #deps: MemoryMonitorDeps;
  #softLimitMb = 6144;
  #timer?: ReturnType<typeof setInterval>;
  #lastPressureActionAt = 0;
  #cachedSnapshot?: { snap: MemorySnapshot; at: number };
  #inflightSnapshot?: Promise<MemorySnapshot>;

  constructor(deps: MemoryMonitorDeps) {
    this.#deps = deps;
  }

  configure(options: { softLimitMb?: number }): void {
    if (typeof options.softLimitMb === 'number' && Number.isFinite(options.softLimitMb)) {
      const next = Math.max(0, Math.min(65_536, Math.round(options.softLimitMb)));
      if (next !== this.#softLimitMb) {
        this.#softLimitMb = next;
        this.#cachedSnapshot = undefined;
      }
    }
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.sweepPressure().catch((error) => {
        console.warn('[memory-monitor] 周期巡检异常:', error instanceof Error ? error.message : error);
      });
    }, PRESSURE_SWEEP_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (!this.#timer) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** 主动回收隐藏态 Overlay / Popover 与未挂载输入护盾（`idleMs = 0` 表示立即回收）。 */
  reclaimShellSurfaces(idleMs = 0, options: { includeOverlay?: boolean } = {}): number {
    const overlay = options.includeOverlay === false ? 0 : (this.#deps.getOverlayHost()?.reclaimIdle(idleMs) ?? 0);
    const popover = this.#deps.getPopoverHost()?.reclaimIdle(idleMs) ?? 0;
    const tooltip = this.#deps.getTooltipHost()?.reclaimIdle(idleMs) ?? 0;
    const shield = this.#deps.getManager()?.reclaimIdleShield(idleMs) ?? 0;
    return overlay + popover + tooltip + shield;
  }

  /** 采集按 PID 去重后的完整内存快照（带 2.5s 短期缓存与并发去重，避免多视图同时轮询反复采样）。 */
  async snapshot(options: { force?: boolean } = {}): Promise<MemorySnapshot> {
    const now = Date.now();
    if (!options.force && this.#cachedSnapshot && now - this.#cachedSnapshot.at < SNAPSHOT_CACHE_TTL_MS) {
      return this.#cachedSnapshot.snap;
    }
    if (this.#inflightSnapshot) return this.#inflightSnapshot;
    const task = this.#collectSnapshot()
      .then((snap) => {
        this.#cachedSnapshot = { snap, at: Date.now() };
        return snap;
      })
      .finally(() => {
        if (this.#inflightSnapshot === task) this.#inflightSnapshot = undefined;
      });
    this.#inflightSnapshot = task;
    return task;
  }

  async #readAppMetrics(): Promise<ProcessMetric[]> {
    if (this.#deps.getAppMetrics) {
      return await this.#deps.getAppMetrics();
    }
    const { app } = await import('electron');
    return app.getAppMetrics();
  }

  async #collectSnapshot(): Promise<MemorySnapshot> {
    const [appMetrics, sysMem] = await Promise.all([
      this.#readAppMetrics(),
      this.#deps.readSystemMemoryKb ? this.#deps.readSystemMemoryKb() : readSystemMemoryKb(),
    ]);

    const rawMetrics: RawAppMetric[] = appMetrics.map((metric) => ({
      pid: metric.pid,
      type: metric.type,
      name: metric.name,
      serviceName: metric.serviceName,
      workingSetSizeKb: metric.memory?.workingSetSize ?? 0,
      privateBytesKb: metric.memory?.privateBytes,
      cpuPercent: metric.cpu?.percentCPUUsage ?? 0,
    }));

    const manager = this.#deps.getManager();
    const envInputs = manager ? manager.memoryInputs() : { environments: [], shellProcesses: [] };

    const shellProcesses: RawShellProcessInfo[] = [...envInputs.shellProcesses];
    const win = this.#deps.getWindow();
    if (win && !win.isDestroyed()) {
      const pid = win.webContents.getOSProcessId();
      if (Number.isInteger(pid) && pid > 0) shellProcesses.push({ pid, label: 'Warren 主窗口外壳' });
    }
    shellProcesses.push(...(this.#deps.getOverlayHost()?.processInfos() ?? []));
    shellProcesses.push(...(this.#deps.getPopoverHost()?.processInfos() ?? []));
    shellProcesses.push(...(this.#deps.getTooltipHost()?.processInfos() ?? []));

    const pluginHost = this.#deps.getPlugins();
    const pluginList = pluginHost
      ? await pluginHost.list().catch((error) => {
          console.warn('[memory-monitor] 读取插件列表失败:', error instanceof Error ? error.message : error);
          return [];
        })
      : [];

    const needsPsTable = pluginList.some((item) => {
      const workerPid = pluginHost?.pidOf(item.id);
      const extPids = pluginHost?.externalPidsOf?.(item.id) ?? [];
      return Boolean(workerPid || extPids.length > 0);
    });
    const psTable = needsPsTable
      ? await (this.#deps.readProcessTable ? this.#deps.readProcessTable() : readProcessTable()).catch((error) => {
          console.warn('[memory-monitor] 读取进程表失败:', error instanceof Error ? error.message : error);
          return [] as PsProcessEntry[];
        })
      : [];
    const psByPid = new Map<number, PsProcessEntry>();
    for (const row of psTable) psByPid.set(row.pid, row);
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    const knownMetricPids = new Set(rawMetrics.map((m) => m.pid));
    const excludedExternalPids = new Set<number>([process.pid]);
    for (const shell of shellProcesses) {
      if (Number.isInteger(shell.pid) && shell.pid > 0) excludedExternalPids.add(shell.pid);
    }
    for (const item of pluginList) {
      const pid = pluginHost?.pidOf(item.id);
      if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) excludedExternalPids.add(pid);
    }

    const plugins: RawPluginProcessInfo[] = pluginList.map((item) => {
      const workerPid = pluginHost?.pidOf(item.id);
      const reportedPids = pluginHost?.externalPidsOf?.(item.id) ?? [];
      const descendants = workerPid ? collectDescendantPids(workerPid, psTable, currentUid) : [];
      const extraPidSet = new Set<number>();
      for (const pid of [...descendants, ...reportedPids]) {
        if (!Number.isInteger(pid) || pid <= 1 || excludedExternalPids.has(pid)) continue;
        const psRow = psByPid.get(pid);
        if (!psRow) continue;
        if (currentUid !== undefined && psRow.uid !== currentUid) continue;
        extraPidSet.add(pid);
        if (!knownMetricPids.has(pid)) {
          knownMetricPids.add(pid);
          rawMetrics.push({
            pid,
            type: 'External',
            name: `${item.name} 守护进程`,
            workingSetSizeKb: psRow.rssKb,
            cpuPercent: 0,
          });
        }
      }
      const extraPids = [...extraPidSet];
      const crashed = pluginHost?.crashOf?.(item.id) ?? item.crashed;
      return {
        id: item.id,
        name: item.name,
        runtime: item.runtime,
        status: item.status,
        pid: workerPid,
        ...(extraPids.length > 0 ? { extraPids } : {}),
        ...(crashed ? { crashed } : {}),
      };
    });

    const snap = aggregateMemorySnapshot({
      softLimitMb: this.#softLimitMb,
      systemTotalKb: sysMem.totalKb,
      systemFreeKb: sysMem.freeKb,
      metrics: rawMetrics,
      environments: envInputs.environments,
      plugins,
      shellProcesses,
    });

    // 软顶为 0（不设软顶）时，若宿主机可用内存读数不可信（如 macOS vm_stat 失败退回 os.freemem()）
    // 或 Warren 自身无进程占用，绝不因低估的 freeRatio 触发永久红警。
    const accurate = sysMem.accurate !== false;
    if (this.#softLimitMb === 0 && (!accurate || snap.totalMemoryKb === 0)) {
      return { ...snap, pressure: 'normal' };
    }
    return snap;
  }

  /**
   * 周期性内存水位巡检：
   * 1. 超过 3 分钟未用的隐藏 Popover/Tooltip/护盾自动回收（保留预热的共享 Overlay 避免弹窗反复冷启）；
   * 2. 总内存超软顶且度过冷却期时，一并回收闲置 Overlay、休眠闲置标签，再按迟滞目标（85%）休眠非保护后台环境。
   */
  async sweepPressure(): Promise<{ sleptTabs: number; hibernated: string[]; reclaimedShells: number }> {
    let reclaimedShells = this.reclaimShellSurfaces(SHELL_IDLE_RECLAIM_MS, { includeOverlay: false });
    const manager = this.#deps.getManager();
    if (!manager || this.#softLimitMb <= 0 || !manager.hasRunningEnvironments()) {
      return { sleptTabs: 0, hibernated: [], reclaimedShells };
    }
    const now = Date.now();
    if (now - this.#lastPressureActionAt < PRESSURE_COOLDOWN_MS) {
      return { sleptTabs: 0, hibernated: [], reclaimedShells };
    }

    const snap = await this.snapshot({ force: true });
    if (snap.totalMemoryKb <= this.#softLimitMb * 1024) {
      return { sleptTabs: 0, hibernated: [], reclaimedShells };
    }

    this.#lastPressureActionAt = now;
    reclaimedShells += this.#deps.getOverlayHost()?.reclaimIdle(SHELL_IDLE_RECLAIM_MS) ?? 0;
    const sleptTabs = manager.sleepIdleTabs();
    const toHibernate = pickPressureHibernations(snap, this.#softLimitMb);
    const hibernated: string[] = [];
    for (const id of toHibernate) {
      if (
        manager.hibernate(id, `内存水位超出 ${Math.round((this.#softLimitMb / 1024) * 10) / 10} GB`, {
          trigger: 'memory-pressure',
        })
      ) {
        hibernated.push(id);
      }
    }
    if (sleptTabs > 0 || hibernated.length > 0) {
      this.#deps.store.record(
        makeEvent(
          'memory.pressure',
          `内存水位超限（${Math.round(snap.totalMemoryKb / 1024)} MB > ${this.#softLimitMb} MB）：休眠 ${hibernated.length} 个后台环境、释放 ${sleptTabs} 个非激活标签`,
          'system',
        ),
      );
    }
    return { sleptTabs, hibernated, reclaimedShells };
  }
}
