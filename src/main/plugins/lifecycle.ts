/**
 * 插件生命周期管理：启停、热重载、激活/销毁、崩溃状态与指数退避重连、事件订阅强清理。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { EnvironmentManager } from '../environments';
import type { Store } from '../store';
import { pluginAutoApproves } from '../domain/approval.ts';
import { createHandlers, dispatchHostCall } from './api/index.ts';
import type { HostHandler } from './api/types.ts';
import { currentCaller, currentEnvironmentId, currentLeaseId, runWithPluginContext } from './call-context.ts';
import type { PluginEventBus } from './event-bus.ts';
import { evaluatePluginCompatibility } from './compat.ts';
import { assertPluginStylesExist, hashPluginDir, pluginError, readRawPluginPackageAt } from './installer-fs.ts';
import { PluginCrashBreaker } from '../startup-safety.ts';
import type { PluginProxyCleanupReason } from './plugin-proxy-cleanup.ts';
import { filterOwnedExternalPids, readProcessTable, type PsProcessEntry } from './process-table.ts';
import { tierOf, type Permission } from '../../shared/permissions.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import type { PluginPackage } from './package.ts';
import type { PluginState } from './registry.ts';
import type { LogLevel, PluginCrashInfo, PluginRuntimeAdapter } from './runtime-base.ts';
import { HOST_BOOTSTRAP, HostRuntime } from './runtime-host.ts';
import { SANDBOX_BOOTSTRAP, SandboxRuntime } from './runtime-sandbox.ts';
import type { NetGuardOptions, RawTransportRequest, RawTransportResponse } from './net-guard.ts';
import type { PluginApprovalGate } from './approval-gate.ts';
import type { PluginSettings } from './settings.ts';
import { PluginStorage } from './storage.ts';
import type { InstalledPlugin, PluginDisposeReason, PluginStatus } from '../../shared/types.ts';

export interface ActivePlugin {
  instanceId: string;
  adapter: PluginRuntimeAdapter;
  storage: PluginStorage;
  settings: PluginSettings;
  handlers: Record<string, HostHandler>;
  permissions: ReadonlySet<Permission>;
  startedAt: number;
  disposing?: boolean;
  disposed: boolean;
}

export interface CrashRecord {
  count: number;
  lastAt: number;
  reason: 'timeout' | 'exit';
  message: string;
}

export function isNeedsConfiguration(error: unknown): boolean {
  return (error as { name?: string })?.name === 'NeedsConfigurationError';
}

class CancelledActivationError extends Error {
  constructor() {
    super('activation cancelled');
    this.name = 'CancelledActivationError';
  }
}

const DEFAULT_RECONNECT_BASE_MS = 1000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 3;
const CRASH_RESET_WINDOW_MS = 60_000;
const DEFAULT_ACTIVATE_CONCURRENCY = 4;
const BATCH_NOTIFY_DEBOUNCE_MS = 80;

export interface LifecycleDeps {
  root: string;
  manager: EnvironmentManager;
  store: Store;
  db: DatabaseSync;
  eventBus: PluginEventBus;
  getState: () => PluginState;
  saveState: () => Promise<void>;
  readPackage: (id: string) => Promise<PluginPackage>;
  settingsFor: (id: string, pkg?: PluginPackage) => Promise<PluginSettings>;
  decorate: (pkg: PluginPackage, dir: string) => Promise<InstalledPlugin>;
  dirFor: (id: string) => string;
  log: (id: string, level: LogLevel, message: string) => Promise<void>;
  onSignal: (pluginId: string, channel: string, payload: unknown) => void;
  onChange: () => void;
  /** 门面互斥锁包装器（仅供 `#autoReconnect` 等内部异步定时器入口加锁，B3）。 */
  runLocked?: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  /** 脱离创建子进程时的 ALS 持锁快照（防重连定时器误触 `PLUGIN_LOCK_REENTRANT`）。 */
  runDetached?: <T>(fn: () => T) => T;
  /** 在 worker 确认退出后回退该插件托管的环境代理/CA（PB5 PW1）。 */
  restoreProxiesForPlugin?: (id: string, reason?: PluginProxyCleanupReason) => Promise<string[]>;
  /** 宿主版本号（用于启动/启用/重载前校验 `engines.warren`）。 */
  appVersion?: string;
  /** 单插件连续崩溃熔断窗口与阈值（默认 10s / 2 次）。 */
  crashWindowMs?: number;
  crashThreshold?: number;
  /** OD-2：宿主审批门实例（透传给 `createHandlers`）。 */
  approvalGate?: PluginApprovalGate;
  /** PB2：受控网络守卫与可注入代理会话请求通道。 */
  netGuard?: NetGuardOptions;
  proxyFetch?: (
    envId: string,
    req: RawTransportRequest,
  ) => Promise<{ response: RawTransportResponse; cleanup?: () => Promise<void> }>;
  /** 可选注入：替代 `/bin/ps` 采集（供无真实守护进程的单测使用）。 */
  readProcessTable?: () => Promise<PsProcessEntry[]>;
  reconnectBaseMs?: number;
  maxReconnectAttempts?: number;
}

export class PluginLifecycle {
  #deps: LifecycleDeps;
  #hostBootstrapPath: string;
  #sandboxBootstrapPath: string;
  #active = new Map<string, ActivePlugin>();
  #declaredPermissions = new Map<string, ReadonlySet<Permission>>();
  #externalPids = new Map<string, Set<number>>();
  #status = new Map<string, { status: PluginStatus; detail?: string }>();
  #crashed = new Map<string, CrashRecord>();
  #autoDisabled = new Map<string, string>();
  #crashHistory = new Map<string, { count: number; lastAt: number }>();
  #crashBreaker: PluginCrashBreaker;
  #reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #bootstrapsPromise?: Promise<void>;
  #epoch = new Map<string, number>();
  #activating = new Map<string, Promise<void>>();
  #pendingQueue: string[] = [];
  #pendingSet = new Set<string>();
  #batchRunner?: (id: string) => Promise<void>;
  #notifyTimer?: ReturnType<typeof setTimeout>;
  #notifyDirty = false;
  #disposed = false;

  constructor(deps: LifecycleDeps) {
    this.#deps = deps;
    this.#hostBootstrapPath = path.join(deps.root, '.runtime', 'host-bootstrap.mjs');
    this.#sandboxBootstrapPath = path.join(deps.root, '.runtime', 'sandbox-bootstrap.mjs');
    this.#crashBreaker = new PluginCrashBreaker({
      windowMs: deps.crashWindowMs,
      threshold: deps.crashThreshold,
    });
  }

  autoDisabledReasonOf(id: string): string | undefined {
    return this.#autoDisabled.get(id);
  }

  /** 清除崩溃记录与熔断状态（用于升级回滚恢复健康旧版时消除残标）。 */
  clearCrashState(id: string): void {
    this.#crashed.delete(id);
    this.#autoDisabled.delete(id);
    this.#crashHistory.delete(id);
    this.#crashBreaker.reset(id);
  }

  async #ensureCompatible(id: string): Promise<boolean> {
    if (!this.#deps.appVersion) return true;
    const rawPkg = await readRawPluginPackageAt(this.#deps.dirFor(id));
    const compat = evaluatePluginCompatibility(rawPkg, this.#deps.appVersion);
    if (compat.compatible) return true;
    const reason = compat.reason ?? `插件 ${id} 与当前宿主版本 ${this.#deps.appVersion} 不兼容`;
    this.#clearReconnectTimer(id);
    this.#status.set(id, { status: 'incompatible', detail: reason });
    await this.#deps.log(id, 'warn', `兼容性检查未通过，已跳过启动并回退代理: ${reason}`);
    if (this.#deps.restoreProxiesForPlugin) {
      await this.#deps.restoreProxiesForPlugin(id, 'incompatible').catch((error) => {
        console.warn(
          `[plugins:compat] 回退不兼容插件 ${id} 托管配置失败:`,
          error instanceof Error ? error.message : error,
        );
      });
    }
    this.#deps.onChange();
    return false;
  }

  /** 进程内幂等写入两份 worker bootstrap，避免每个插件激活反复覆盖写盘。 */
  async ensureBootstraps(): Promise<void> {
    if (!this.#bootstrapsPromise) {
      this.#bootstrapsPromise = (async () => {
        await mkdir(path.dirname(this.#hostBootstrapPath), { recursive: true });
        await Promise.all([
          writeFile(this.#hostBootstrapPath, HOST_BOOTSTRAP),
          writeFile(this.#sandboxBootstrapPath, SANDBOX_BOOTSTRAP),
        ]);
      })().catch((error) => {
        this.#bootstrapsPromise = undefined;
        throw error;
      });
    }
    return this.#bootstrapsPromise;
  }

  /** 注册表读完后先把已启用插件标为 starting，避免在后台激活完成前误显示为 disabled。 */
  markStarting(enabledIds: string[]): void {
    for (const id of enabledIds) {
      if (!this.#active.has(id)) {
        this.#status.set(id, { status: 'starting' });
      }
    }
  }

  async activateAll(enabledIds: string[], options: { concurrency?: number; notify?: boolean } = {}): Promise<void> {
    const enabledSet = new Set(this.#deps.getState().enabled);
    const ids = [...new Set(enabledIds)].filter((id) => enabledSet.has(id) && !this.#active.has(id));
    if (ids.length === 0 || this.#disposed) return;

    this.markStarting(ids);
    const notify = options.notify === true;
    const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length || 4;
    const requested = options.concurrency ?? DEFAULT_ACTIVATE_CONCURRENCY;
    const concurrency = Math.max(1, Math.min(requested, cpuCount, ids.length));

    for (const id of ids) {
      if (!this.#activating.has(id) && !this.#pendingSet.has(id)) {
        this.#pendingSet.add(id);
        this.#pendingQueue.push(id);
      }
    }

    const runOne = (id: string): Promise<void> => {
      const existing = this.#activating.get(id);
      if (existing) return existing;
      this.#removeFromQueue(id);
      if (this.#disposed || this.#active.has(id) || !this.#deps.getState().enabled.includes(id)) {
        return Promise.resolve();
      }
      const epoch = this.#currentEpoch(id);
      let task: Promise<void> | undefined;
      task = (async () => {
        try {
          if (!(await this.#ensureCompatible(id))) return;
          const pkg = await this.#deps.readPackage(id);
          if (this.#disposed || this.#currentEpoch(id) !== epoch || !this.#deps.getState().enabled.includes(id)) {
            return;
          }
          await this.#activateWithEpoch(pkg, epoch);
        } catch (error) {
          if (error instanceof CancelledActivationError) return;
          if (!this.#disposed && this.#currentEpoch(id) === epoch && this.#deps.getState().enabled.includes(id)) {
            this.#status.set(id, { status: 'error', detail: (error as Error).message });
          }
        } finally {
          if (this.#activating.get(id) === task) this.#activating.delete(id);
          if (notify && !this.#disposed && this.#deps.getState().enabled.includes(id)) {
            this.#scheduleBatchNotify();
          }
        }
      })();
      this.#activating.set(id, task);
      return task;
    };

    this.#batchRunner = runOne;
    try {
      const workers = Array.from({ length: concurrency }, async () => {
        while (!this.#disposed) {
          const nextId = this.#pendingQueue.shift();
          if (!nextId) break;
          this.#pendingSet.delete(nextId);
          await runOne(nextId);
        }
      });
      await Promise.allSettled(workers);
      // 兜底等待被 waitReady() 提前插队拉起的同批次任务全部收尾
      const remaining = ids.map((id) => this.#activating.get(id)).filter((p): p is Promise<void> => Boolean(p));
      if (remaining.length > 0) await Promise.allSettled(remaining);
    } finally {
      if (this.#batchRunner === runOne) this.#batchRunner = undefined;
      if (notify) this.#flushBatchNotify();
    }
  }

  /** 若插件正在后台排队或激活中，等待其就绪；仍在队列里时立即插队拉起。 */
  async waitReady(id: string): Promise<void> {
    if (this.#disposed || this.#active.has(id)) return;
    const inflight = this.#activating.get(id);
    if (inflight) {
      await inflight;
      return;
    }
    if (this.#pendingSet.has(id) && this.#batchRunner) {
      this.#removeFromQueue(id);
      await this.#batchRunner(id);
      return;
    }
    // 处于 loadState() 与 activateEnabled() 之间的极窄窗口：按需直接激活并登记到 #activating
    if (this.#deps.getState().enabled.includes(id) && this.#status.get(id)?.status === 'starting') {
      const epoch = this.#currentEpoch(id);
      let task: Promise<void> | undefined;
      task = (async () => {
        try {
          await this.ensureBootstraps();
          if (!(await this.#ensureCompatible(id))) return;
          const pkg = await this.#deps.readPackage(id);
          if (this.#disposed || this.#currentEpoch(id) !== epoch || !this.#deps.getState().enabled.includes(id)) {
            return;
          }
          await this.#activateWithEpoch(pkg, epoch);
        } catch (error) {
          if (error instanceof CancelledActivationError) return;
          if (!this.#disposed && this.#currentEpoch(id) === epoch && this.#deps.getState().enabled.includes(id)) {
            this.#status.set(id, { status: 'error', detail: (error as Error).message });
          }
        } finally {
          if (this.#activating.get(id) === task) this.#activating.delete(id);
        }
      })();
      this.#activating.set(id, task);
      await task;
    }
  }

  activeOf(id: string): ActivePlugin | undefined {
    return this.#active.get(id);
  }

  /** 返回指定已激活插件的工作进程 OS PID（用于内存归因）。 */
  pidOf(id: string): number | undefined {
    return this.#active.get(id)?.adapter.pid;
  }

  statusOf(id: string): { status: PluginStatus; detail?: string } {
    return this.#status.get(id) ?? { status: 'disabled' };
  }

  setStatus(id: string, status: { status: PluginStatus; detail?: string }): void {
    this.#status.set(id, status);
  }

  deleteStatus(id: string): void {
    this.#status.delete(id);
    this.#crashed.delete(id);
    this.#autoDisabled.delete(id);
    this.#crashHistory.delete(id);
    this.#crashBreaker.reset(id);
    this.#externalPids.delete(id);
  }

  /** 返回当前插件已通过校验登记的外部存活守护进程 PID（PC2）。 */
  externalPidsOf(id: string): number[] {
    return [...(this.#externalPids.get(id) ?? [])];
  }

  /** 核验并更新 `runtime: 'host'` 插件上报的外部守护进程 PID（上限 32，UID 必须匹配且存活）。 */
  async reportExternalPids(
    id: string,
    runtime: 'sandbox' | 'host',
    rawPids: unknown,
  ): Promise<{ accepted: number[]; rejected: unknown[] }> {
    if (runtime !== 'host') {
      pluginError('PLUGIN_RUNTIME_FORBIDDEN', '仅 runtime=host 插件允许上报外部进程 PID');
    }
    if (!Array.isArray(rawPids)) {
      pluginError('PLUGIN_BAD_REQUEST', 'reportExternalPids 需要 PID 数字数组');
    }
    if (rawPids.length > 32) {
      pluginError('PLUGIN_BAD_REQUEST', '单插件上报外部进程 PID 上限为 32 个');
    }
    if (rawPids.length === 0) {
      this.#externalPids.delete(id);
      return { accepted: [], rejected: [] };
    }
    const expectedEpoch = this.#currentEpoch(id);
    const startActive = this.#active.get(id);
    const table = await (this.#deps.readProcessTable ? this.#deps.readProcessTable() : readProcessTable());
    if (
      this.#disposed ||
      !startActive ||
      startActive.disposed ||
      startActive.disposing ||
      this.#active.get(id) !== startActive ||
      this.#currentEpoch(id) !== expectedEpoch
    ) {
      return { accepted: [], rejected: [] };
    }
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    const { accepted, rejected } = filterOwnedExternalPids(rawPids as number[], table, currentUid, process.pid);
    if (accepted.length > 0) this.#externalPids.set(id, new Set(accepted));
    else this.#externalPids.delete(id);
    return { accepted, rejected };
  }

  /** PC2：向活跃 worker 无感推送最新设置值（零重启）；若无活跃 worker 返回 false。 */
  pushSettings(id: string, pkg: PluginPackage, settings: PluginSettings): boolean {
    const active = this.#active.get(id);
    if (!active || active.disposed || active.disposing) return false;
    active.settings = settings;
    settings.warmSecrets(pkg.contributes.settings);
    const values = settings.get(pkg.contributes.settings);
    active.adapter.pushSettings?.(values);
    return true;
  }

  isCrashed(id: string): boolean {
    return this.#crashed.has(id);
  }

  crashOf(id: string): CrashRecord | undefined {
    return this.#crashed.get(id);
  }

  async enable(id: string, actor: 'human' | 'agent' = 'human'): Promise<InstalledPlugin> {
    const epoch = this.#bumpEpoch(id);
    this.#removeFromQueue(id);
    this.#clearReconnectTimer(id);
    this.#crashed.delete(id);
    this.#autoDisabled.delete(id);
    this.#crashHistory.delete(id);
    this.#crashBreaker.reset(id);
    const inflight = this.#activating.get(id);
    if (inflight) {
      await inflight.catch((err: unknown) => {
        console.warn(`[plugins:enable] 等待旧激活结束失败 plugin=${id}:`, err);
      });
    }
    await this.deactivate(id, 'reload');
    if (!(await this.#ensureCompatible(id))) {
      pluginError('PLUGIN_INCOMPATIBLE', this.#status.get(id)?.detail ?? `插件 ${id} 与当前宿主版本不兼容`);
    }
    const pkg = await this.#deps.readPackage(id);
    const state = this.#deps.getState();
    if (!state.enabled.includes(id)) state.enabled.push(id);
    await this.#deps.saveState();
    this.#status.set(id, { status: 'starting' });
    await this.#activateWithEpoch(pkg, epoch);
    this.#deps.onChange();
    this.#deps.store.record({
      id: crypto.randomUUID(),
      type: 'plugin.enabled',
      actor,
      message: `plugin ${id} enabled (${pkg.permissions.length} permissions, runtime ${pkg.runtime})`,
      createdAt: new Date().toISOString(),
    });
    return this.#deps.decorate(pkg, this.#deps.dirFor(id));
  }

  async disable(
    id: string,
    reason: PluginDisposeReason = 'disable',
    options: { skipProxyRestore?: boolean } = {},
  ): Promise<void> {
    this.#bumpEpoch(id);
    this.#removeFromQueue(id);
    this.#clearReconnectTimer(id);
    this.#crashed.delete(id);
    this.#crashHistory.delete(id);
    this.#deps.eventBus.unsubscribePlugin(id);
    const state = this.#deps.getState();
    state.enabled = state.enabled.filter((entry) => entry !== id);
    await this.#deps.saveState();
    const inflight = this.#activating.get(id);
    if (inflight) {
      await inflight.catch((err: unknown) => {
        console.warn(`[plugins:disable] 等待进行中激活结束失败 plugin=${id}:`, err);
      });
    }
    await this.deactivate(id, reason);
    // PB5 (PW1)：仅在确认 worker 退出（deactivate 完成）后，对主动停用执行托管代理/CA 快照回退
    if (reason === 'disable' && !options.skipProxyRestore && this.#deps.restoreProxiesForPlugin) {
      await this.#deps.restoreProxiesForPlugin(id, 'disable').catch((error) => {
        console.warn(`[plugins:disable] 回退插件 ${id} 托管配置失败:`, error instanceof Error ? error.message : error);
      });
    }
    if (reason !== 'error' && this.#status.has(id)) {
      this.#status.set(id, { status: 'disabled' });
    }
    this.#deps.onChange();
  }

  /** 重载：候选先起，成功再替换；失败保留旧实例，同时保证旧实例全部事件订阅被彻底回收。 */
  async reload(id: string): Promise<InstalledPlugin> {
    this.#clearReconnectTimer(id);
    const inflight = this.#activating.get(id);
    if (inflight) {
      await inflight.catch((err: unknown) => {
        console.warn(`[plugins:reload] 等待进行中激活结束失败 plugin=${id}:`, err);
      });
    }
    const epoch = this.#bumpEpoch(id);
    this.#removeFromQueue(id);
    if (!(await this.#ensureCompatible(id))) {
      await this.deactivate(id, 'reload');
      pluginError('PLUGIN_INCOMPATIBLE', this.#status.get(id)?.detail ?? `插件 ${id} 与当前宿主版本不兼容`);
    }
    const pkg = await this.#deps.readPackage(id);
    const previous = this.#active.get(id);
    const candidateInstanceId = crypto.randomUUID();
    let candidate: ActivePlugin;
    try {
      candidate = await this.#createActive(pkg, candidateInstanceId, epoch);
    } catch (error) {
      this.#deps.eventBus.unsubscribeInstance(id, candidateInstanceId);
      if (error instanceof CancelledActivationError) {
        return this.#deps.decorate(pkg, this.#deps.dirFor(id));
      }
      const err = error as Error & { code?: string };
      this.#status.set(id, {
        status: previous ? 'running' : isNeedsConfiguration(error) ? 'needs-configuration' : 'error',
        detail: previous ? `重载失败，保留旧实例: ${err.message}` : err.message,
      });
      await this.#deps.log(id, 'error', `reload 失败${previous ? '，保留旧实例' : ''}: ${err.message}`);
      this.#deps.onChange();
      return this.#deps.decorate(pkg, this.#deps.dirFor(id));
    }

    if (this.#disposed || this.#currentEpoch(id) !== epoch || !this.#deps.getState().enabled.includes(id)) {
      this.#deps.eventBus.unsubscribeInstance(id, candidateInstanceId);
      await this.#disposeActive(id, candidate, this.#disposed ? 'shutdown' : 'reload');
      return this.#deps.decorate(pkg, this.#deps.dirFor(id));
    }

    this.#crashed.delete(id);
    this.#crashHistory.delete(id);
    this.#active.set(id, candidate);
    this.#status.set(id, { status: 'running' });
    // 强不变量：清除旧实例/历史遗留的全部订阅，仅保留本次重载成功后的新实例订阅
    this.#deps.eventBus.clearExceptInstance(id, candidate.instanceId);
    if (previous) {
      await this.#disposeActive(id, previous, 'reload');
      if (this.#active.get(id) === candidate) candidate.storage.refreshKv();
    }
    await this.#deps.log(id, 'info', `reloaded (runtime ${pkg.runtime})`);
    this.#deps.onChange();
    return this.#deps.decorate(pkg, this.#deps.dirFor(id));
  }

  /** 手动或退避重连已崩溃的插件。 */
  async reconnect(id: string): Promise<InstalledPlugin> {
    const epoch = this.#bumpEpoch(id);
    this.#removeFromQueue(id);
    this.#clearReconnectTimer(id);
    this.#crashed.delete(id);
    this.#crashHistory.delete(id);
    const inflight = this.#activating.get(id);
    if (inflight) {
      await inflight.catch((err: unknown) => {
        console.warn(`[plugins:reconnect] 等待进行中激活结束失败 plugin=${id}:`, err);
      });
    }
    if (!(await this.#ensureCompatible(id))) {
      await this.deactivate(id, 'reload');
      pluginError('PLUGIN_INCOMPATIBLE', this.#status.get(id)?.detail ?? `插件 ${id} 与当前宿主版本不兼容`);
    }
    const pkg = await this.#deps.readPackage(id);
    if (!this.#deps.getState().enabled.includes(id)) {
      pluginError('PLUGIN_DISABLED', `插件 ${id} 未启用`);
    }
    await this.deactivate(id, 'reload');
    this.#status.set(id, { status: 'starting' });
    await this.#activateWithEpoch(pkg, epoch);
    this.#deps.onChange();
    return this.#deps.decorate(pkg, this.#deps.dirFor(id));
  }

  async activate(pkg: PluginPackage): Promise<void> {
    await this.#activateWithEpoch(pkg, this.#currentEpoch(pkg.id));
  }

  async #activateWithEpoch(pkg: PluginPackage, expectedEpoch: number): Promise<void> {
    const id = pkg.id;
    if (this.#disposed || this.#currentEpoch(id) !== expectedEpoch || !this.#deps.getState().enabled.includes(id)) {
      return;
    }
    const instanceId = crypto.randomUUID();
    try {
      const active = await this.#createActive(pkg, instanceId, expectedEpoch);
      if (this.#disposed || this.#currentEpoch(id) !== expectedEpoch || !this.#deps.getState().enabled.includes(id)) {
        this.#deps.eventBus.unsubscribeInstance(id, instanceId);
        await this.#disposeActive(id, active, this.#disposed ? 'shutdown' : 'reload');
        return;
      }
      const previous = this.#active.get(id);
      this.#crashed.delete(id);
      this.#active.set(id, active);
      this.#status.set(id, { status: 'running' });
      if (previous && previous !== active) await this.#disposeActive(id, previous, 'reload');
      await this.#deps.log(id, 'info', `activated (runtime ${pkg.runtime})`);
    } catch (error) {
      this.#deps.eventBus.unsubscribeInstance(id, instanceId);
      if (error instanceof CancelledActivationError) return;
      if (this.#disposed || this.#currentEpoch(id) !== expectedEpoch || !this.#deps.getState().enabled.includes(id)) {
        return;
      }
      const err = error as Error & { code?: string };
      const needsConfiguration = isNeedsConfiguration(error);
      this.#status.set(id, {
        status: needsConfiguration ? 'needs-configuration' : 'error',
        detail: err.message,
      });
      await this.#deps.log(id, needsConfiguration ? 'warn' : 'error', `激活失败: ${err.message}`);
      this.#deps.store.record({
        id: crypto.randomUUID(),
        type: 'plugin.failed',
        actor: 'system',
        message: `[${id}] 激活失败: ${err.message}`,
        createdAt: new Date().toISOString(),
      });
    }
  }

  async deactivate(id: string, reason: PluginDisposeReason = 'disable'): Promise<void> {
    this.#clearReconnectTimer(id);
    this.#deps.eventBus.unsubscribePlugin(id);
    this.#externalPids.delete(id);
    const active = this.#active.get(id);
    if (!active) return;
    this.#active.delete(id);
    await this.#disposeActive(id, active, reason);
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#clearNotifyTimer();
    this.#pendingQueue.length = 0;
    this.#pendingSet.clear();
    for (const timer of this.#reconnectTimers.values()) clearTimeout(timer);
    this.#reconnectTimers.clear();
    // 等待所有进行中的后台激活检测到 disposed 并销毁其刚起的子进程，杜绝孤儿进程泄漏
    const inflight = [...this.#activating.values()];
    if (inflight.length > 0) await Promise.allSettled(inflight);
    const ids = [...this.#active.keys()];
    await Promise.allSettled(ids.map((id) => this.deactivate(id, 'shutdown')));
  }

  async #createActive(pkg: PluginPackage, instanceId: string, expectedEpoch: number): Promise<ActivePlugin> {
    const id = pkg.id;
    const dir = this.#deps.dirFor(id);
    let storageToClose: PluginStorage | undefined;
    let adapterToDispose: PluginRuntimeAdapter | undefined;
    const assertAlive = (): void => {
      if (this.#disposed || this.#currentEpoch(id) !== expectedEpoch || !this.#deps.getState().enabled.includes(id)) {
        throw new CancelledActivationError();
      }
    };
    try {
      assertAlive();
      const install = this.#deps.getState().installs[id];
      await assertPluginStylesExist(dir, pkg.styles);
      if (!install?.devLinkPath) {
        const recorded = install?.digest;
        const actual = await hashPluginDir(dir);
        assertAlive();
        if (recorded && recorded !== actual) {
          throw Object.assign(new Error('插件目录内容与安装时不一致（摘要不符），请重新安装'), {
            code: 'PLUGIN_DIGEST_MISMATCH',
          });
        }
      }

      const dataDir = path.join(path.dirname(this.#deps.root), 'plugin-data', id);
      const storage = new PluginStorage({ dir, dataDir, pluginId: id, db: this.#deps.db });
      storageToClose = storage;
      await storage.load();
      this.#declaredPermissions.set(id, new Set(pkg.permissions));
      const settings = await this.#deps.settingsFor(id, pkg);
      // 仅在激活阶段预热解密 secret（list/decorate 热路径永不解密，H4）
      settings.warmSecrets(pkg.contributes.settings);
      assertAlive();

      const handlers = createHandlers({
        pluginId: id,
        runtime: pkg.runtime,
        currentEnvironmentId,
        currentCaller,
        require: (permission) => this.requirePermission(id, permission),
        manager: this.#deps.manager,
        storage,
        settings,
        descriptors: pkg.contributes.settings,
        record: (type, message, actor) => {
          this.#deps.store.record({
            id: crypto.randomUUID(),
            type,
            actor: actor ?? (currentCaller() === 'ui' ? 'human' : 'agent'),
            message: `[${id}] ${message}`,
            createdAt: new Date().toISOString(),
          });
        },
        log: (level, message) => void this.#deps.log(id, level, message),
        signal: (channel, payload) => this.#deps.onSignal(id, channel, payload),
        withLease: (envId, fn) => this.withLease(id, envId, fn, currentLeaseId()),
        subscribeEvents: (rawFilter) => this.#deps.eventBus.subscribe(id, rawFilter, instanceId),
        unsubscribeEvents: (subscriptionId) => {
          this.#deps.eventBus.unsubscribe(id, subscriptionId);
        },
        reportExternalPids: (rawPids) => this.reportExternalPids(id, pkg.runtime, rawPids),
        approvalGate: this.#deps.approvalGate,
        netGuard: this.#deps.netGuard,
        proxyFetch: this.#deps.proxyFetch,
      });

      const log = (level: LogLevel, message: string) => void this.#deps.log(id, level, message);
      let activeRef: ActivePlugin | undefined;
      const onCrash = (info: PluginCrashInfo) => {
        if (activeRef) this.#handleCrash(id, activeRef, info);
      };
      const onRecycle = () => {
        if (activeRef) this.#handleRecycle(id, activeRef);
      };

      const guardedHostCall = (
        callPath: string,
        args: unknown[],
        context: {
          environmentId?: string;
          leaseId?: string;
          caller?: 'ui' | 'agent';
          signal?: AbortSignal;
          deadlineAt?: number;
        },
      ) => {
        const assertInstanceAlive = (): void => {
          if (this.#disposed || !activeRef || activeRef.disposed) {
            throw Object.assign(new Error(`PLUGIN_INSTANCE_DISPOSED: 插件 ${id} 实例已停用或被替换`), {
              code: 'PLUGIN_INSTANCE_DISPOSED',
            });
          }
          // 销毁阶段仅允许 storage.*/log.* 收尾持久化，硬阻断对外副作用（environment/browser/events/signal）
          if (activeRef.disposing) {
            if (!callPath.startsWith('storage.') && !callPath.startsWith('log.')) {
              throw Object.assign(new Error(`PLUGIN_INSTANCE_DISPOSED: 插件 ${id} 正在销毁，拒绝执行 ${callPath}`), {
                code: 'PLUGIN_INSTANCE_DISPOSED',
              });
            }
            return;
          }
          if (this.#currentEpoch(id) !== expectedEpoch) {
            throw Object.assign(new Error(`PLUGIN_INSTANCE_DISPOSED: 插件 ${id} 实例已停用或被替换`), {
              code: 'PLUGIN_INSTANCE_DISPOSED',
            });
          }
        };
        assertInstanceAlive();
        return runWithPluginContext(
          {
            pluginId: id,
            environmentId: context.environmentId,
            leaseId: context.leaseId,
            caller: context.caller,
            signal: context.signal,
            deadlineAt: context.deadlineAt,
          },
          () => {
            assertInstanceAlive();
            return dispatchHostCall(handlers, callPath, args);
          },
        );
      };

      let adapter: PluginRuntimeAdapter;
      if (pkg.runtime === 'host') {
        if (!pkg.host) pluginError('PLUGIN_PACKAGE_INVALID', 'runtime=host 的插件必须声明 host 入口');
        await this.ensureBootstraps();
        adapter = new HostRuntime({
          pluginId: id,
          entryPath: path.join(dir, pkg.host),
          bootstrapPath: this.#hostBootstrapPath,
          log,
          onCrash,
          onRecycle,
          onHostCall: guardedHostCall,
        });
      } else {
        if (!pkg.server) pluginError('PLUGIN_PACKAGE_INVALID', 'runtime=sandbox 的插件必须声明 server 入口');
        await this.ensureBootstraps();
        const entryPath = path.join(dir, pkg.server);
        const code = await readFile(entryPath, 'utf8');
        adapter = new SandboxRuntime({
          pluginId: id,
          entryPath,
          code,
          bootstrapPath: this.#sandboxBootstrapPath,
          log,
          onCrash,
          onRecycle,
          onHostCall: guardedHostCall,
        });
      }

      activeRef = {
        instanceId,
        adapter,
        storage,
        settings,
        handlers,
        permissions: new Set(pkg.permissions),
        startedAt: Date.now(),
        disposing: false,
        disposed: false,
      };

      assertAlive();
      adapterToDispose = adapter;
      await adapter.start();
      assertAlive();
      adapterToDispose = undefined;
      return activeRef;
    } catch (error) {
      if (adapterToDispose) {
        await adapterToDispose.dispose('error').catch((err: unknown) => {
          ignoreExpectedCleanupError(err, 'already-closed', { context: `plugins:disposeOnActivateFail:${id}` });
        });
      }
      storageToClose?.close();
      throw error;
    }
  }

  #currentEpoch(id: string): number {
    return this.#epoch.get(id) ?? 0;
  }

  #bumpEpoch(id: string): number {
    const next = this.#currentEpoch(id) + 1;
    this.#epoch.set(id, next);
    return next;
  }

  #removeFromQueue(id: string): void {
    if (!this.#pendingSet.delete(id)) return;
    const index = this.#pendingQueue.indexOf(id);
    if (index >= 0) this.#pendingQueue.splice(index, 1);
  }

  #scheduleBatchNotify(): void {
    this.#notifyDirty = true;
    if (this.#notifyTimer) return;
    this.#notifyTimer = setTimeout(() => {
      this.#notifyTimer = undefined;
      this.#flushBatchNotify();
    }, BATCH_NOTIFY_DEBOUNCE_MS);
    this.#notifyTimer.unref();
  }

  #clearNotifyTimer(): void {
    if (this.#notifyTimer) {
      clearTimeout(this.#notifyTimer);
      this.#notifyTimer = undefined;
    }
    this.#notifyDirty = false;
  }

  #flushBatchNotify(): void {
    if (this.#notifyTimer) {
      clearTimeout(this.#notifyTimer);
      this.#notifyTimer = undefined;
    }
    if (!this.#notifyDirty || this.#disposed) return;
    this.#notifyDirty = false;
    this.#deps.onChange();
  }

  #handleRecycle(id: string, instance: ActivePlugin): void {
    if (this.#disposed || instance.disposed || instance.disposing || this.#active.get(id) !== instance) return;
    if (!this.#deps.getState().enabled.includes(id)) return;
    const startRecycle = () => {
      const run = () => this.reload(id);
      return this.#deps.runLocked ? this.#deps.runLocked(id, run) : run();
    };
    const task = this.#deps.runDetached ? this.#deps.runDetached(startRecycle) : startRecycle();
    void task.catch((error) => {
      console.warn(`[plugins:recycle] 插件 ${id} 平滑回收重启失败:`, error instanceof Error ? error.message : error);
    });
  }

  #handleCrash(id: string, instance: ActivePlugin, info: PluginCrashInfo): void {
    if (this.#disposed || this.#active.get(id) !== instance) return;
    instance.disposed = true;
    this.#active.delete(id);
    this.#deps.eventBus.unsubscribePlugin(id);
    this.#externalPids.delete(id);
    instance.storage.close();

    const now = Date.now();
    const prev = this.#crashHistory.get(id);
    const ranHealthy = now - instance.startedAt >= CRASH_RESET_WINDOW_MS;
    const count = !prev || ranHealthy ? 1 : prev.count + 1;
    this.#crashHistory.set(id, { count, lastAt: now });
    this.#crashed.set(id, { count, lastAt: now, reason: info.reason, message: info.message });
    const breaker = this.#crashBreaker.recordCrash(id, instance.startedAt, now);

    if (breaker.trip) {
      const reason = breaker.reason ?? `短时间内连续崩溃 ${breaker.count} 次，已自动熔断停用`;
      this.#clearReconnectTimer(id);
      this.#autoDisabled.set(id, reason);
      const state = this.#deps.getState();
      state.enabled = state.enabled.filter((entry) => entry !== id);
      void this.#deps.saveState();
      this.#status.set(id, { status: 'error', detail: `${reason}（最近错误: ${info.message}）` });
      void this.#deps.log(id, 'error', `${reason}: ${info.message}`);
      this.#deps.store.record({
        id: crypto.randomUUID(),
        type: 'plugin.auto_disabled',
        actor: 'system',
        message: `[${id}] ${reason}: ${info.message}`,
        createdAt: new Date().toISOString(),
      });
      if (this.#deps.restoreProxiesForPlugin) {
        void this.#deps.restoreProxiesForPlugin(id, 'crash-breaker').catch((error) => {
          console.warn(
            `[plugins:crash-breaker] 回退插件 ${id} 托管配置失败:`,
            error instanceof Error ? error.message : error,
          );
        });
      }
      this.#deps.onChange();
      return;
    }

    this.#status.set(id, { status: 'error', detail: info.message });

    void this.#deps.log(id, 'error', `插件进程崩溃（${info.reason}）: ${info.message}`);
    this.#deps.store.record({
      id: crypto.randomUUID(),
      type: 'plugin.failed',
      actor: 'system',
      message: `[${id}] 进程异常退出: ${info.message}`,
      createdAt: new Date().toISOString(),
    });
    this.#deps.onChange();

    const maxAttempts = this.#deps.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
    const baseMs = this.#deps.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    if (!this.#disposed && this.#deps.getState().enabled.includes(id) && count <= maxAttempts && baseMs > 0) {
      const delayMs = baseMs * 2 ** (count - 1);
      this.#clearReconnectTimer(id);
      const timer = setTimeout(() => {
        this.#reconnectTimers.delete(id);
        if (this.#disposed || !this.#deps.getState().enabled.includes(id)) return;
        const startReconnect = () => {
          const run = () => this.#autoReconnect(id);
          return this.#deps.runLocked ? this.#deps.runLocked(id, run) : run();
        };
        const task = this.#deps.runDetached ? this.#deps.runDetached(startReconnect) : startReconnect();
        void task.catch((error) => {
          console.warn(`[plugins:reconnect] 插件 ${id} 自动重连失败:`, error instanceof Error ? error.message : error);
        });
      }, delayMs);
      timer.unref();
      this.#reconnectTimers.set(id, timer);
    }
  }

  async #autoReconnect(id: string): Promise<void> {
    const epoch = this.#bumpEpoch(id);
    if (!(await this.#ensureCompatible(id))) {
      await this.deactivate(id, 'reload');
      return;
    }
    const pkg = await this.#deps.readPackage(id);
    if (!this.#deps.getState().enabled.includes(id)) return;
    await this.deactivate(id, 'reload');
    this.#status.set(id, { status: 'starting' });
    await this.#activateWithEpoch(pkg, epoch);
    this.#deps.onChange();
  }

  #clearReconnectTimer(id: string): void {
    const timer = this.#reconnectTimers.get(id);
    if (!timer) return;
    clearTimeout(timer);
    this.#reconnectTimers.delete(id);
  }

  async #disposeActive(id: string, active: ActivePlugin, reason: PluginDisposeReason): Promise<void> {
    active.disposing = true;
    try {
      await active.adapter.dispose(reason);
    } catch (error) {
      await this.#deps.log(id, 'warn', `dispose 失败: ${(error as Error).message}`);
    } finally {
      active.disposed = true;
      active.storage.close();
    }
  }

  /**
   * 这个能力此刻算不算已授予。
   * 严格判定顺序：`tier === 'denied'` 拒 → `revoked` 拒 → `granted` 放 → `pluginAutoApproves && tier === 'confirm'` 放。
   */
  hasPermission(id: string, permission: Permission): boolean {
    if (tierOf(permission) === 'denied') return false;
    const declared = this.#active.get(id)?.permissions ?? this.#declaredPermissions.get(id);
    if (declared && !declared.has(permission)) return false;
    const state = this.#deps.getState();
    if ((state.revoked?.[id] ?? []).includes(permission)) return false;
    if ((state.granted[id] ?? []).includes(permission)) return true;
    return pluginAutoApproves(this.#deps.store.appSettings()) && tierOf(permission) === 'confirm';
  }

  requirePermission(id: string, permission: Permission): void {
    if (!this.hasPermission(id, permission)) {
      pluginError('PLUGIN_PERMISSION_DENIED', `插件 ${id} 没有 ${permission} 权限`);
    }
  }

  /** 写操作惰性取 lease：只读命令不再把控制权从人手里抢走。 */
  async withLease<T>(
    id: string,
    envId: string,
    fn: (leaseId: string) => Promise<T>,
    existingLeaseId?: string,
  ): Promise<T> {
    if (existingLeaseId) {
      this.#deps.manager.assertWritable(envId, existingLeaseId);
      return fn(existingLeaseId);
    }
    const lease = this.#deps.manager.acquire(envId, 'agent', `plugin:${id}`);
    try {
      return await fn(lease.leaseId);
    } finally {
      try {
        this.#deps.manager.release(envId, lease.leaseId, 'agent');
      } catch (err) {
        console.warn(`[plugins:lifecycle] release lease skipped env=${envId}:`, err);
      }
    }
  }
}
