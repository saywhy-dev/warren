import { rmSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Session } from 'electron';
import type { X509Certificate } from 'node:crypto';
import { clearDownloads } from '../browser/downloads.ts';
import { clearCachedSnapshots } from '../browser/ops/diff.ts';
import { EnvPending } from '../browser/pending.ts';
import { DEFAULT_APP_SETTINGS } from '../domain/settings-defaults.ts';
import { resolveEffectiveSettings, type StartupEnvSnapshot } from '../domain/effective-settings.ts';
import { makeEvent, safeEnvKey, toEnvironment, type EnvironmentPatch } from '../domain/environment.ts';
import {
  pickReclaimCandidates,
  reclaimDecision,
  tabReclaimDecision,
  type ReclaimFacts,
  type ReclaimTrigger,
} from '../domain/reclaim-policy.ts';
import { CapacityLedger, type SlotFailureInfo } from './capacity-ledger.ts';
import { absorbSyncPromiseRejection, flushDeferredWakeLoads, waitForLoad, type DeferredWakeLoad } from './wake-sync.ts';
import type { Store } from '../store.ts';
import type { Tab, TabManager } from '../tabs.ts';
import type {
  Creator,
  EditDirtiness,
  EnvMemoryProtectionReason,
  EnvRunPhase,
  Environment,
  EnvironmentConfig,
  EnvironmentRuntimeDetail,
  LruEvictAction,
  PluginBusEventType,
  SpaceId,
} from '../../shared/types.ts';

/** 扫描间隔：只是掂一下 lastActive，别太勤。 */
const DORMANT_SWEEP_MS = 30_000;

export interface EnvironmentSpaces {
  person: TabManager;
  agent: TabManager;
  active: SpaceId;
}

export const SPACE_IDS: readonly SpaceId[] = ['person', 'agent'];

export interface LifecycleDeps {
  store: Pick<
    Store,
    'create' | 'remove' | 'update' | 'configFor' | 'runningSnapshot' | 'saveRunning' | 'tabsFor' | 'saveTabs' | 'record'
  > &
    Partial<Pick<Store, 'createWithStatus' | 'updateByPlugin' | 'revertPluginManagedConfigs'>>;
  prepareSession: (
    id: string,
    config: EnvironmentConfig,
  ) => Promise<{ session: Session; trustedCa: X509Certificate | undefined }>;
  prepareWakeSession: (
    id: string,
    config: EnvironmentConfig,
  ) => { session: Session; trustedCa: X509Certificate | undefined };
  syncSessionNetwork?: (
    id: string,
    config?: EnvironmentConfig,
    options?: { forceCloseConnections?: boolean },
  ) => Promise<void>;
  ensureNetworkSynced?: (id: string) => Promise<void>;
  clearStorageData: (id: string) => Promise<void>;
  dropNet: (id: string) => void;
  ensureDirectory?: (dir: string) => Promise<void>;
  removeDirectory?: (dir: string) => Promise<void>;
  wireDownloads: (ses: Session, envId: string, pendingFor: (envId: string) => EnvPending | undefined) => void;
  attachSessionTelemetry: (ses: Session) => void;
  detachNet: (id: string) => void;
  detachTelemetry: (id: string) => void;
  clearTelemetry?: (id: string) => void;
  isNetBusy: (id: string) => boolean;
  createSpaceManager: (
    id: string,
    space: SpaceId,
    ses: Session,
    trustedCa: X509Certificate | undefined,
    pending: EnvPending,
  ) => TabManager;
  newTabUrl: (id: string) => string;
  decorate: (env: Environment) => Environment;
  selectEnv: (id: string) => void;
  clearSelectedIf: (id: string) => void;
  getSelectedId: () => string | undefined;
  hasLiveLease: (id: string) => boolean;
  hasManagedSession?: (id: string) => boolean;
  inFlightCommands?: (id: string) => number;
  clearLeaseAndShield: (id: string) => void;
  closeEnvDevTools: (spaces: EnvironmentSpaces) => void;
  destroyAllDevTools: () => void;
  onChange: () => void;
  onSweep?: () => void;
  emitBusEvent: (type: PluginBusEventType, environmentId: string, payload: Record<string, unknown>) => void;
  startupEnv?: StartupEnvSnapshot;
  maxRunning?: number;
  idleMs?: number;
  tabSleepMs?: number;
  lazyRestoreTabs?: boolean;
  throttleBackgroundTabs?: boolean;
  lruEvictAction?: LruEvictAction;
  pinnedEnvIds?: string[];
  now?: () => number;
  monoNow?: () => number;
  waitForInitialLoad?: (tab: Tab, timeoutMs: number) => Promise<void>;
}

export interface HibernateGuardResult {
  readonly ok: boolean;
  readonly blockedReason?: string;
  readonly dirtyTabCount?: number;
  readonly confirmToken?: string;
}

interface RuntimeMeta {
  revision: number;
  since: string;
  fallbackBase?: 'stopped' | 'dormant';
  failureStage?: SlotFailureInfo['stage'];
  reason?: string;
  retryable: boolean;
}

function classifyStartFailureStage(error: unknown): SlotFailureInfo['stage'] {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (message.includes('proxy') || message.includes('certificate') || message.includes('ca')) return 'proxy';
  if (message.includes('capacity')) return 'quota';
  return 'session';
}

/**
 * 环境生命周期协作者：
 * 负责 `create` / `remove` / `update`、`start` / `stop` / `hibernate` / `wake` /
 * 代际容量账本准入、统一回收判定（`reclaimDecision` / `tabReclaimDecision`）、
 * `restoreRunning` 及标签快照持久化。
 *
 * 注意：对 Electron 只用 `import type`，运行态资源通过 `LifecycleDeps` 注入，
 * 以便 `node --test` 直接加载本模块做纯逻辑与生命周期状态机单测。
 */
export class EnvLifecycle {
  #deps: LifecycleDeps;
  #spaces = new Map<string, EnvironmentSpaces>();
  /** 休眠中的环境：页面已销毁，配置 / session / 标签快照都还在。 */
  #dormant = new Set<string>();
  /** 每个运行中环境的待处理队列（popup / download）与下载句柄表。 */
  #pending = new Map<string, EnvPending>();
  /** 每个环境最后一次被用到（单调时钟 ms）。初始化/唤醒进入 ready 时强制写入，缺失则为 null。 */
  #lastActive = new Map<string, number>();
  /**
   * 上次写进库的标签快照（`*` 前缀表示激活的那个）。
   *
   * 标签的 `onChanged` 会被标题 / 图标 / 加载态**频繁**触发，不去重就变成一路写库；
   * 而标签表只记 URL 与激活位，所以这串字符串一样就没必要写。
   */
  #tabSnapshot = new Map<string, string>();
  /** 唤醒瞬间新标签 URL 还是空的，这期间不许 rememberTabs 把快照覆盖成空。 */
  #waking = new Set<string>();
  /** hibernate 销毁标签时 onSpaceEmpty 不该把「休眠」改写成「主动停止」。 */
  #hibernating = new Set<string>();
  #starting = new Map<string, Promise<Environment>>();
  /** 独立跟踪尚未彻底收敛的启动任务（即使 stop() 已提前摘除 #starting，remove() 仍须排空等待）。 */
  #pendingStarts = new Map<string, Set<Promise<Environment>>>();
  #startAbortControllers = new Map<string, AbortController>();
  #epoch = new Map<string, number>();
  #activeRunIds = new Map<string, string>();
  #runMeta = new Map<string, RuntimeMeta>();
  #capacity: CapacityLedger;
  #maxRunning: number;
  #idleMs: number;
  #tabSleepMs: number;
  #lazyRestoreTabs: boolean;
  #throttleBackgroundTabs: boolean;
  #lruEvictAction: LruEvictAction;
  #pinned = new Set<string>();
  #sweepTimer?: ReturnType<typeof setInterval>;

  constructor(deps: LifecycleDeps) {
    this.#deps = deps;
    const baseSettings = resolveEffectiveSettings(DEFAULT_APP_SETTINGS, deps.startupEnv ?? {});
    this.#maxRunning =
      deps.maxRunning !== undefined && Number.isFinite(deps.maxRunning) && deps.maxRunning >= 0
        ? Math.floor(deps.maxRunning)
        : baseSettings.effectiveMaxRunning;
    this.#idleMs =
      deps.idleMs !== undefined && Number.isFinite(deps.idleMs) && deps.idleMs >= 0
        ? Math.floor(deps.idleMs)
        : baseSettings.effectiveIdleMs;
    this.#tabSleepMs = deps.tabSleepMs ?? 0;
    this.#lazyRestoreTabs = deps.lazyRestoreTabs ?? true;
    this.#throttleBackgroundTabs = deps.throttleBackgroundTabs ?? true;
    this.#lruEvictAction = deps.lruEvictAction ?? 'hibernate';
    if (deps.pinnedEnvIds) {
      for (const id of deps.pinnedEnvIds) this.#pinned.add(id);
    }
    this.#capacity = new CapacityLedger({
      maxRunning: this.#maxRunning,
      evictOne: (requestingEnvId) => this.#evictOneForCapacity(requestingEnvId),
      getProtectedReasons: () => this.#protectedReasonCounts(),
    });
    for (const id of deps.store.runningSnapshot().dormant ?? []) {
      if (deps.store.configFor(id)) {
        this.#dormant.add(id);
        this.#recordRuntime(id, 'dormant', { fallbackBase: 'dormant', retryable: false });
      }
    }
    this.#syncSweepTimer();
  }

  get maxRunning(): number {
    return this.#maxRunning;
  }

  get capacity(): CapacityLedger {
    return this.#capacity;
  }

  /** 对外暴露的单调时钟读取口（供 TabManager 与测试统一基准）。 */
  monoNow(): number {
    return this.#monoNow();
  }

  isTabThrottlingEnabled(): boolean {
    return this.#throttleBackgroundTabs;
  }

  isPinned(id: string): boolean {
    return this.#pinned.has(id);
  }

  lastActiveAt(id: string): number {
    return this.#lastActive.get(id) ?? 0;
  }

  lastActiveMonoMs(id: string): number | null {
    const value = this.#lastActive.get(id);
    return value !== undefined && Number.isFinite(value) ? value : null;
  }

  /** 基于单调时钟计算已闲置秒数（绝不与墙钟 Date.now() 混减）。 */
  idleSecondsOf(id: string): number {
    const last = this.lastActiveMonoMs(id);
    if (last === null || !this.#spaces.has(id)) return 0;
    return Math.max(0, Math.round((this.#monoNow() - last) / 1000));
  }

  /** 解析环境当前显式运行阶段（兼顾启动加载的休眠快照与容量账本）。 */
  phaseOf(id: string): EnvRunPhase {
    const slotPhase = this.#capacity.phaseOf(id);
    if (slotPhase !== 'stopped') return slotPhase;
    if (this.#dormant.has(id)) return 'dormant';
    if (this.#spaces.has(id)) return 'ready';
    return 'stopped';
  }

  /** 返回环境运行体详情（供 `#decorate` 与诊断直接透传）。 */
  runtimeOf(id: string): EnvironmentRuntimeDetail {
    const phase = this.phaseOf(id);
    const runId = this.#capacity.activeRunIdOf(id);
    const meta = this.#runMeta.get(id);
    return {
      phase,
      runId,
      revision: meta?.revision ?? 0,
      since: meta?.since ?? new Date(0).toISOString(),
      ...(meta?.fallbackBase ? { fallbackBase: meta.fallbackBase } : {}),
      ...(meta?.failureStage ? { failureStage: meta.failureStage } : {}),
      ...(meta?.reason ? { reason: meta.reason } : {}),
      retryable: meta?.retryable ?? phase === 'failed',
    };
  }

  /** 聚合环境内存编辑脏状态：任一 edited -> edited，否则任一 unknown -> unknown，否则 clean。 */
  editDirtinessOf(id: string): EditDirtiness {
    const spaces = this.#spaces.get(id);
    if (!spaces) return 'clean';
    const tabs = SPACE_IDS.flatMap((space) => spaces[space].list());
    if (tabs.some((tab) => tab.editDirtiness === 'edited')) return 'edited';
    if (tabs.some((tab) => tab.editDirtiness === 'unknown')) return 'unknown';
    return 'clean';
  }

  /** 统计该环境当前含未保存或未知编辑的标签数量。 */
  dirtyTabCountOf(id: string): number {
    const spaces = this.#spaces.get(id);
    if (!spaces) return 0;
    const tabs = SPACE_IDS.flatMap((space) => spaces[space].list());
    return tabs.filter((tab) => tab.editDirtiness === 'edited' || tab.editDirtiness === 'unknown').length;
  }

  /** 汇总该环境当前所有脏/未知标签的单调 editSeq（供 confirmToken 生成）。 */
  dirtyEditSeqOf(id: string): number {
    const spaces = this.#spaces.get(id);
    if (!spaces) return 0;
    let total = 0;
    for (const space of SPACE_IDS) {
      const manager = spaces[space];
      for (const tab of manager.list()) {
        if (tab.editDirtiness === 'edited' || tab.editDirtiness === 'unknown') {
          const seq = typeof manager.editSeqOf === 'function' ? manager.editSeqOf(tab.id) : 0;
          total += seq;
        }
      }
    }
    return total;
  }

  /** 生成与环境运行代际及当前脏标签集合签名绑定的确定性确认令牌（彻底防跨标签一清一脏和值碰撞）。 */
  confirmTokenOf(id: string): string {
    const runId = this.#capacity.activeRunIdOf(id) ?? this.#activeRunIds.get(id) ?? 'none';
    const spaces = this.#spaces.get(id);
    if (!spaces) return `${id}:${runId}:none:0`;
    const entries: Array<{ key: string; seq: number }> = [];
    let total = 0;
    for (const space of SPACE_IDS) {
      const manager = spaces[space];
      for (const tab of manager.list()) {
        if (tab.editDirtiness === 'edited' || tab.editDirtiness === 'unknown') {
          const seq = typeof manager.editSeqOf === 'function' ? manager.editSeqOf(tab.id) : 0;
          entries.push({ key: `${space}/${tab.id}`, seq });
          total += seq;
        }
      }
    }
    entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const sig = entries.length > 0 ? entries.map((entry) => `${entry.key}=${entry.seq}`).join(',') : 'none';
    return `${id}:${runId}:${sig}:${total}`;
  }

  /** 构建统一回收事实表（绝不把缺失活跃基准伪造成 0）。 */
  reclaimFactsOf(id: string): ReclaimFacts {
    const spaces = this.#spaces.get(id);
    const tabs = spaces ? SPACE_IDS.flatMap((space) => spaces[space].list()) : [];
    const liveTabs = tabs.filter((tab) => !tab.sleeping);
    return {
      envId: id,
      phase: this.phaseOf(id),
      lastActiveMonoMs: this.lastActiveMonoMs(id),
      idleThresholdMs: this.#idleMs,
      isSelected: this.#deps.getSelectedId() === id,
      isPinned: this.#pinned.has(id),
      hasActiveLease: this.#deps.hasLiveLease(id),
      hasManagedSession: this.#deps.hasManagedSession?.(id) ?? false,
      inFlightCommands: this.#deps.inFlightCommands?.(id) ?? 0,
      isAudible: liveTabs.some((tab) => tab.audible),
      isAnyActiveTabLoading: liveTabs.some((tab) => tab.loading),
      hasActiveNetSession: this.#deps.isNetBusy(id),
      dirtyTabStates: tabs.map((tab) => tab.editDirtiness ?? 'clean'),
    };
  }

  /** 将 Agent Lease 状态同步到两个 Space 的 TabManager，控制后台降频开关。 */
  setLeaseActive(id: string, active: boolean): void {
    const spaces = this.#spaces.get(id);
    if (!spaces) return;
    spaces.person.setLeaseActive?.(active);
    spaces.agent.setLeaseActive?.(active);
  }

  #syncSweepTimer(): void {
    const needTimer = this.#idleMs > 0 || this.#tabSleepMs > 0;
    if (needTimer && !this.#sweepTimer) {
      this.#sweepTimer = setInterval(() => this.sweepIdle(), DORMANT_SWEEP_MS);
      this.#sweepTimer.unref?.();
    } else if (!needTimer && this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
  }

  setLimits(limits: {
    maxRunning?: number;
    idleMinutes?: number;
    idleMs?: number;
    tabSleepMinutes?: number;
    lazyRestoreTabs?: boolean;
    throttleBackgroundTabs?: boolean;
    lruEvictAction?: LruEvictAction;
    pinnedEnvIds?: string[];
  }): void {
    let maxChanged = false;
    if (limits.maxRunning !== undefined && Number.isFinite(limits.maxRunning)) {
      const normalized = Math.max(0, Math.floor(limits.maxRunning));
      if (normalized !== this.#maxRunning) {
        this.#maxRunning = normalized;
        maxChanged = true;
      }
    }
    if (limits.idleMs !== undefined && Number.isFinite(limits.idleMs)) {
      this.#idleMs = Math.max(0, Math.floor(limits.idleMs));
    } else if (limits.idleMinutes !== undefined && Number.isFinite(limits.idleMinutes)) {
      this.#idleMs = Math.max(0, Math.min(240, Math.floor(limits.idleMinutes))) * 60_000;
    }
    if (limits.tabSleepMinutes !== undefined && Number.isFinite(limits.tabSleepMinutes)) {
      this.#tabSleepMs = Math.max(0, Math.min(240, Math.floor(limits.tabSleepMinutes))) * 60_000;
    }
    if (typeof limits.lazyRestoreTabs === 'boolean') {
      this.#lazyRestoreTabs = limits.lazyRestoreTabs;
    }
    if (typeof limits.throttleBackgroundTabs === 'boolean') {
      this.#throttleBackgroundTabs = limits.throttleBackgroundTabs;
      for (const spaces of this.#spaces.values()) {
        spaces.person.setThrottleBackgroundTabs?.(limits.throttleBackgroundTabs);
        spaces.agent.setThrottleBackgroundTabs?.(limits.throttleBackgroundTabs);
      }
    }
    if (limits.lruEvictAction === 'hibernate' || limits.lruEvictAction === 'stop') {
      this.#lruEvictAction = limits.lruEvictAction;
    }
    if (Array.isArray(limits.pinnedEnvIds)) {
      this.#pinned = new Set(limits.pinnedEnvIds);
    }
    if (maxChanged) {
      this.#capacity.setMaxRunning(this.#maxRunning, (excess) => {
        this.#reclaimExcess(excess);
      });
    }
    this.#syncSweepTimer();
  }

  get runningCount(): number {
    return this.#spaces.size;
  }

  hasRunningEnvironments(): boolean {
    return this.#spaces.size > 0;
  }

  isRunning(id: string): boolean {
    return this.#spaces.has(id);
  }

  isDormant(id: string): boolean {
    return this.#dormant.has(id);
  }

  spacesFor(id: string): EnvironmentSpaces | undefined {
    return this.#spaces.get(id);
  }

  allSpacesEntries(): Array<[string, EnvironmentSpaces]> {
    return [...this.#spaces.entries()];
  }

  activeSpaceOf(id: string): SpaceId {
    return this.#spaces.get(id)?.active ?? 'person';
  }

  spaceManager(id: string, space?: SpaceId): TabManager | undefined {
    const spaces = this.#spaces.get(id);
    if (!spaces) return undefined;
    return spaces[space ?? spaces.active];
  }

  pendingFor(id: string): EnvPending | undefined {
    return this.#pending.get(id);
  }

  touch(id: string): void {
    this.#lastActive.set(id, this.#monoNow());
  }

  create(input: {
    id: string;
    name?: string;
    proxy?: string | null;
    startUrl?: string;
    headed?: boolean;
    groupId?: string | null;
    operationId?: string;
    createdBy?: Creator;
  }): Environment {
    const createdBy: Creator = input.createdBy ?? 'human';
    const result = this.#deps.store.createWithStatus
      ? this.#deps.store.createWithStatus({ ...input, createdBy })
      : {
          environment: this.#deps.store.create({ ...input, proxy: input.proxy ?? undefined, createdBy }),
          created: true,
        };
    if (result.created) {
      this.#deps.store.record(
        makeEvent(
          'environment.created',
          `environment ${result.environment.id} created`,
          createdBy,
          result.environment.id,
        ),
      );
      this.#deps.onChange();
    }
    return this.#deps.decorate(result.environment);
  }

  #bumpEpoch(id: string): number {
    const next = (this.#epoch.get(id) ?? 0) + 1;
    this.#epoch.set(id, next);
    return next;
  }

  #abortInflightStart(id: string): Promise<Environment> | undefined {
    const controller = this.#startAbortControllers.get(id);
    const inflight = this.#starting.get(id);
    this.#startAbortControllers.delete(id);
    this.#starting.delete(id);
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    return inflight;
  }

  async remove(id: string): Promise<void> {
    this.#bumpEpoch(id);
    const config = this.#deps.store.configFor(id);
    const inflight = this.#abortInflightStart(id);
    const pendingSet = new Set<Promise<Environment>>();
    if (inflight) pendingSet.add(inflight);
    const trackedPending = this.#pendingStarts.get(id);
    if (trackedPending) {
      for (const task of trackedPending) pendingSet.add(task);
    }
    this.stop(id, 'removed');
    if (pendingSet.size > 0) {
      // 等所有在途 start / prepareSession 完全收敛后再删存储目录，防止并发重建已删目录
      await Promise.allSettled([...pendingSet]);
    }
    const leftoverSpaces = this.#spaces.get(id);
    if (leftoverSpaces) {
      this.#teardownSpaces(id, leftoverSpaces, { hibernating: false, skipRememberTabs: true });
    }
    this.#dormant.delete(id);
    this.#pinned.delete(id);
    this.#lastActive.delete(id);
    this.#activeRunIds.delete(id);
    this.#runMeta.delete(id);
    this.#deps.clearSelectedIf(id);
    this.#deps.dropNet(id);
    this.#deps.clearTelemetry?.(id);
    clearDownloads(id);
    clearCachedSnapshots(id);
    this.#tabSnapshot.delete(id);
    await this.#deps.clearStorageData(id);
    this.#deps.store.remove(id);
    // 紧接 store.remove 之后立即派发 env.removed，避免后续磁盘 rm 失败导致事件漏发
    this.#deps.emitBusEvent('env.removed', id, { envId: id });
    if (config) {
      try {
        if (this.#deps.removeDirectory) await this.#deps.removeDirectory(config.storagePath);
        else await rm(config.storagePath, { recursive: true, force: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.#deps.store.record(
          makeEvent('environment.removeFailed', `environment ${id} remove failed: ${message}`, 'system', id),
        );
        throw Object.assign(
          new Error(`environment ${id} removed, but failed to delete ${config.storagePath}: ${message}`),
          { code: 'ENV_REMOVE_FAILED' },
        );
      }
    }
    this.#deps.store.record(makeEvent('environment.removed', `environment ${id} removed`, 'human', id));
    this.#deps.onChange();
  }

  async update(id: string, patch: EnvironmentPatch): Promise<Environment> {
    const updated = this.#deps.store.update(id, patch);
    await this.#deps.syncSessionNetwork?.(id);
    this.#deps.store.record(makeEvent('environment.updated', `environment ${id} updated`, 'human', id));
    this.#deps.onChange();
    return this.#deps.decorate(updated);
  }

  async updateByPlugin(
    id: string,
    pluginId: string,
    patch: { proxy?: string | null; trustedCa?: string | null },
  ): Promise<Environment> {
    const updated = this.#deps.store.updateByPlugin
      ? this.#deps.store.updateByPlugin(id, pluginId, patch)
      : this.#deps.store.update(id, patch);
    await this.#deps.syncSessionNetwork?.(id);
    this.#deps.store.record(
      makeEvent('environment.updated', `environment ${id} updated by plugin ${pluginId}`, 'agent', id),
    );
    this.#deps.onChange();
    return this.#deps.decorate(updated);
  }

  async revertPluginManagedConfigs(pluginId: string): Promise<string[]> {
    const revertedIds = this.#deps.store.revertPluginManagedConfigs
      ? this.#deps.store.revertPluginManagedConfigs(pluginId)
      : [];
    for (const envId of revertedIds) {
      // 同步刷新 running 与 dormant/已缓存 Session（forceCloseConnections 切断旧代理复用连接）
      await this.#deps.syncSessionNetwork?.(envId, undefined, { forceCloseConnections: true });
      this.#deps.store.record(
        makeEvent(
          'environment.proxyReverted',
          `环境 ${envId} 已恢复插件 ${pluginId} 接管前的代理/CA 配置快照`,
          'system',
          envId,
        ),
      );
    }
    if (revertedIds.length > 0) this.#deps.onChange();
    return revertedIds;
  }

  onSpaceEmpty(id: string, space: SpaceId): void {
    if (this.#hibernating.has(id)) return;
    const spaces = this.#spaces.get(id);
    if (!spaces) return;
    if (spaces.person.size === 0 && spaces.agent.size === 0) {
      this.stop(id);
      return;
    }
    if (spaces.active === space) this.#deps.onChange();
  }

  async start(id: string): Promise<Environment> {
    const inflight = this.#starting.get(id);
    if (inflight) return inflight;
    const controller = new AbortController();
    const task = this.#startImpl(id, controller.signal).finally(() => {
      if (this.#starting.get(id) === task) this.#starting.delete(id);
      if (this.#startAbortControllers.get(id) === controller) this.#startAbortControllers.delete(id);
      const pending = this.#pendingStarts.get(id);
      if (pending) {
        pending.delete(task);
        if (pending.size === 0) this.#pendingStarts.delete(id);
      }
    });
    this.#starting.set(id, task);
    this.#startAbortControllers.set(id, controller);
    let pending = this.#pendingStarts.get(id);
    if (!pending) {
      pending = new Set();
      this.#pendingStarts.set(id, pending);
    }
    pending.add(task);
    return task;
  }

  async #startImpl(id: string, signal: AbortSignal): Promise<Environment> {
    const config = this.#deps.store.configFor(id);
    if (!config) throw Object.assign(new Error(`unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
    if (this.#spaces.has(id)) return this.#deps.decorate(toEnvironment(config));

    const epoch = this.#epoch.get(id) ?? 0;
    const aborted = (): boolean =>
      signal.aborted || (this.#epoch.get(id) ?? 0) !== epoch || !this.#deps.store.configFor(id);
    const wasDormant = this.#dormant.has(id);
    const fallbackBase: 'stopped' | 'dormant' = wasDormant ? 'dormant' : 'stopped';

    // 1. 创建目录 / Session / 视图之前先经代际容量账本原子预留槽位（绑定 AbortSignal 以响应 stop/remove 立即取消）
    let slotLease;
    try {
      slotLease = await this.#capacity.acquireSlot(id, 'start', { signal });
    } catch (error) {
      if (aborted()) {
        return this.#handleAbortedStart(id, config);
      }
      throw error;
    }
    const runId = slotLease.runId;
    if (slotLease.reused && this.#spaces.has(id)) {
      return this.#deps.decorate(toEnvironment(config));
    }
    if (aborted()) {
      this.#capacity.releaseSlot(id, runId, this.#deps.store.configFor(id) ? fallbackBase : 'removed');
      return this.#handleAbortedStart(id, config);
    }
    this.#activeRunIds.set(id, runId);
    this.#recordRuntime(id, 'starting', { fallbackBase, retryable: false });

    let ownedSpaces: EnvironmentSpaces | undefined;
    let sessionPrepared = false;
    const detachNetIfSafe = () => {
      if (!sessionPrepared || this.#spaces.has(id)) return;
      // 仅当没有新代 start 接管时才摘除 netOps，防止误伤紧随其后的新代会话
      if (!this.#starting.has(id) || this.#activeRunIds.get(id) === runId) {
        this.#deps.detachNet(id);
      }
    };
    const releaseAndCleanupPartial = (
      finalPhase: 'stopped' | 'dormant' | 'failed' | 'removed',
      failure?: SlotFailureInfo,
    ) => {
      if (ownedSpaces && this.#spaces.get(id) === ownedSpaces) {
        // 启动/恢复失败或中止时严禁 rememberTabs 覆盖原有休眠/历史标签快照
        this.#teardownSpaces(id, ownedSpaces, { hibernating: wasDormant, skipRememberTabs: true });
      } else if (this.#activeRunIds.get(id) === runId) {
        const partial = this.#spaces.get(id);
        if (partial) this.#teardownSpaces(id, partial, { hibernating: wasDormant, skipRememberTabs: true });
        else detachNetIfSafe();
      } else {
        detachNetIfSafe();
      }
      if (this.#activeRunIds.get(id) === runId) {
        this.#activeRunIds.delete(id);
      }
      this.#capacity.releaseSlot(id, runId, finalPhase, failure);
    };

    if (wasDormant) this.#waking.add(id);
    try {
      if (aborted()) {
        releaseAndCleanupPartial(this.#deps.store.configFor(id) ? fallbackBase : 'removed');
        return this.#handleAbortedStart(id, config);
      }

      if (this.#deps.ensureDirectory) await this.#deps.ensureDirectory(config.storagePath);
      else await mkdir(config.storagePath, { recursive: true });
      if (aborted()) {
        releaseAndCleanupPartial(this.#deps.store.configFor(id) ? fallbackBase : 'removed');
        return this.#handleAbortedStart(id, config);
      }

      sessionPrepared = true;
      const { session, trustedCa } = await this.#deps.prepareSession(id, config);
      if (aborted()) {
        releaseAndCleanupPartial(this.#deps.store.configFor(id) ? fallbackBase : 'removed');
        return this.#handleAbortedStart(id, config);
      }
      if (this.#spaces.has(id)) {
        if (this.#activeRunIds.get(id) === runId) {
          this.#activeRunIds.delete(id);
        }
        return this.#deps.decorate(toEnvironment(config));
      }
      if (this.#capacity.activeRunIdOf(id) !== runId) {
        releaseAndCleanupPartial(this.#deps.store.configFor(id) ? fallbackBase : 'removed');
        return this.#handleAbortedStart(id, config);
      }

      const first = this.#materialize(id, config, session, trustedCa);
      ownedSpaces = this.#spaces.get(id);
      if (first) await (this.#deps.waitForInitialLoad ?? waitForLoad)(first, 30_000);
      if (aborted()) {
        releaseAndCleanupPartial(this.#deps.store.configFor(id) ? fallbackBase : 'removed');
        return this.#handleAbortedStart(id, config);
      }

      const latestConfig = this.#deps.store.configFor(id);
      if (!latestConfig) {
        releaseAndCleanupPartial('removed');
        throw Object.assign(new Error(`unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
      }

      // 严格校验 promoteToResident 返回值：若代际已失效则立即销毁刚建出的视图，绝不留幽灵活体视图
      if (!this.#capacity.promoteToResident(id, runId)) {
        releaseAndCleanupPartial(this.#deps.store.configFor(id) ? fallbackBase : 'removed');
        return this.#handleAbortedStart(id, latestConfig);
      }

      // 进入 ready 前强制初始化单调活跃基准，绝不留 0 等外部补 touch()
      this.#lastActive.set(id, this.#monoNow());
      this.#dormant.delete(id);
      this.#recordRuntime(id, 'ready', { retryable: false });

      this.#deps.store.record(makeEvent('environment.started', `environment ${id} started`, 'human', id));
      this.#deps.emitBusEvent('env.status', id, { status: 'running', reason: 'start' });
      // headed=false：起了但不把人正在看的页面切走（批量拉起环境时界面不该被刷来刷去）
      if (latestConfig.headed) this.#deps.selectEnv(id);
      this.rememberRunning();
      this.#deps.onChange();
      return this.#deps.decorate(toEnvironment(latestConfig));
    } catch (error) {
      if (aborted()) {
        releaseAndCleanupPartial(this.#deps.store.configFor(id) ? fallbackBase : 'removed');
        return this.#handleAbortedStart(id, config);
      }
      const stage = classifyStartFailureStage(error);
      const reason = error instanceof Error ? error.message : String(error);
      const exists = Boolean(this.#deps.store.configFor(id));
      const ownsCurrentRun = this.#activeRunIds.get(id) === runId;
      releaseAndCleanupPartial(exists ? 'failed' : 'removed', { stage, reason, fallbackBase });
      if (exists && ownsCurrentRun) {
        this.#recordRuntime(id, 'failed', { fallbackBase, failureStage: stage, reason, retryable: true });
        this.#deps.onChange();
      }
      throw error;
    } finally {
      if (wasDormant) this.#waking.delete(id);
    }
  }

  #handleAbortedStart(id: string, fallbackConfig: EnvironmentConfig): Environment {
    const latest = this.#deps.store.configFor(id);
    if (!latest) throw Object.assign(new Error(`unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
    return this.#deps.decorate(toEnvironment(latest ?? fallbackConfig));
  }

  stop(id: string, reason = 'stop'): void {
    this.#bumpEpoch(id);
    const hadInflightStart = Boolean(this.#abortInflightStart(id));
    const wasDormant = this.#dormant.delete(id);
    const spaces = this.#spaces.get(id);
    const runId = this.#capacity.activeRunIdOf(id) ?? this.#activeRunIds.get(id) ?? null;
    const finalPhase = reason === 'removed' ? 'removed' : 'stopped';
    if (!spaces) {
      if (hadInflightStart || runId) {
        // 中止尚在 prepareSession 阶段的启动时显式摘除网络拦截器防泄漏
        this.#deps.detachNet(id);
      }
      if (runId) {
        this.#capacity.releaseSlot(id, runId, finalPhase);
        this.#activeRunIds.delete(id);
      } else {
        // 休眠态无活跃槽位时仍须同步 CapacityLedger 终态，避免 phaseOf 残留旧 'dormant'
        this.#capacity.markInactivePhase(id, finalPhase);
      }
      if (finalPhase === 'removed') {
        this.#runMeta.delete(id);
      } else {
        this.#recordRuntime(id, 'stopped', { retryable: false });
      }
      if (wasDormant) {
        this.#deps.emitBusEvent('env.status', id, { status: 'stopped', reason });
      }
      this.rememberRunning();
      this.#deps.onChange();
      return;
    }

    if (runId) {
      this.#capacity.beginExit(id, runId, 'stopping');
      this.#recordRuntime(id, 'stopping', { retryable: false });
    }
    this.#teardownSpaces(id, spaces, { hibernating: false });
    if (runId) {
      this.#capacity.releaseSlot(id, runId, finalPhase);
      this.#activeRunIds.delete(id);
    }
    if (finalPhase === 'removed') {
      this.#runMeta.delete(id);
    } else {
      this.#recordRuntime(id, 'stopped', { retryable: false });
    }

    this.#deps.store.record(makeEvent('environment.stopped', `environment ${id} stopped`, 'human', id));
    this.#deps.emitBusEvent('env.status', id, { status: 'stopped', reason });
    // 停掉 = 不再「运行中」。正常退出走的就是这条路（`shutdown()` 逐个 stop），
    // 所以下次启动不会把用户主动关掉的环境又拉起来。
    this.rememberRunning();
    this.#deps.onChange();
  }

  /**
   * 带未保存编辑护栏与编辑代际令牌的手动休眠入口（供 IPC / CLI 单项休眠调用）。
   * 存在 `edited` 或 `unknown` 标签时：
   * - 未传 `discardUnsaved: true` 返回 `{ ok: false, blockedReason: 'unsaved-edits', dirtyTabCount, confirmToken }`；
   * - 传入了非空 `confirmToken` 且与当前最新令牌不一致时再次拦截，防止弹窗期间新增编辑被静默丢弃。
   */
  hibernateWithGuard(
    id: string,
    reason = 'manual',
    options: { discardUnsaved?: boolean; confirmToken?: string } = {},
  ): HibernateGuardResult {
    const spaces = this.#spaces.get(id);
    if (!spaces || this.#dormant.has(id)) return { ok: false };
    if (this.#deps.getSelectedId() === id) return { ok: false, blockedReason: 'selected-in-ui' };
    if (this.#deps.hasLiveLease(id) || this.#deps.hasManagedSession?.(id)) {
      return { ok: false, blockedReason: 'active-lease' };
    }
    const dirtyTabCount = this.dirtyTabCountOf(id);
    if (dirtyTabCount > 0) {
      const latestToken = this.confirmTokenOf(id);
      if (options.discardUnsaved !== true) {
        return { ok: false, blockedReason: 'unsaved-edits', dirtyTabCount, confirmToken: latestToken };
      }
      if (
        typeof options.confirmToken === 'string' &&
        options.confirmToken.length > 0 &&
        options.confirmToken !== latestToken
      ) {
        return { ok: false, blockedReason: 'unsaved-edits', dirtyTabCount, confirmToken: latestToken };
      }
    }
    this.#commitHibernate(id, spaces, reason);
    return { ok: true };
  }

  /**
   * 休眠：把页面与 renderer 进程放掉，但保留 session（登录态 / 代理 / CA）、配置、
   * 标签快照与运行态。下次任何一次「用到这个环境」都由 `wake()` 透明复活。
   *
   * 传入 `options.trigger` 时严格经统一 `reclaimDecision` 并在销毁前复核；
   * 手动路径默认启用脏页护栏，需显式传 `discardUnsaved: true` 才会放弃未保存编辑。
   */
  hibernate(
    id: string,
    reason = 'manual',
    options: { discardUnsaved?: boolean; trigger?: ReclaimTrigger } = {},
  ): boolean {
    if (options.trigger) {
      const spaces = this.#spaces.get(id);
      if (!spaces || this.#dormant.has(id)) return false;
      const decision = reclaimDecision(this.reclaimFactsOf(id), options.trigger, this.#monoNow());
      if (!decision.allowed) return false;
      this.#commitHibernate(id, spaces, reason);
      return true;
    }
    return this.hibernateWithGuard(id, reason, { discardUnsaved: options.discardUnsaved }).ok;
  }

  #commitHibernate(id: string, spaces: EnvironmentSpaces, reason: string): void {
    this.#bumpEpoch(id);
    const runId = this.#capacity.activeRunIdOf(id) ?? this.#activeRunIds.get(id) ?? null;
    if (runId) {
      this.#capacity.beginExit(id, runId, 'hibernating');
      this.#recordRuntime(id, 'hibernating', { fallbackBase: 'dormant', retryable: false });
    }

    this.#teardownSpaces(id, spaces, { hibernating: true });
    this.#dormant.add(id);
    this.#lastActive.delete(id);
    if (runId) {
      this.#capacity.releaseSlot(id, runId, 'dormant');
      this.#activeRunIds.delete(id);
    }
    this.#recordRuntime(id, 'dormant', { fallbackBase: 'dormant', retryable: false });

    this.#deps.store.record(makeEvent('env.dormant', `${id} 进入休眠（${reason}）`, 'system', id));
    this.#deps.emitBusEvent('env.status', id, { status: 'dormant', reason });
    this.rememberRunning();
    this.#deps.onChange();
  }

  /**
   * 透明唤醒：同步经 `CapacityLedger.tryAcquireSlotSync` 预留槽位并按标签快照恢复视图。
   * 若正在异步 start 中则拒绝重复同步恢复；若槽满且全部槽位受保护，抛出 `CapacityBlockedError` 并保留休眠态。
   */
  wake(id: string): boolean {
    if (!this.#dormant.has(id) || this.#spaces.has(id) || this.#starting.has(id)) return false;
    const config = this.#deps.store.configFor(id);
    if (!config) {
      this.#dormant.delete(id);
      return false;
    }
    const acquired = this.#capacity.tryAcquireSlotSync(id, 'wake', (reqId) => this.#evictOneForCapacity(reqId));
    if (!acquired.ok) {
      throw acquired.error;
    }
    const runId = acquired.lease.runId;
    this.#activeRunIds.set(id, runId);
    this.#recordRuntime(id, 'waking', { fallbackBase: 'dormant', retryable: false });

    let ownedSpaces: EnvironmentSpaces | undefined;
    let syncPromise: Promise<void> | undefined;
    let syncHandled = false;
    // #waking 保护必须覆盖整个唤醒、#materialize 以及异常回滚结束之后，严禁覆盖原 dormant 标签快照
    this.#waking.add(id);
    try {
      if (this.#capacity.activeRunIdOf(id) !== runId) {
        throw Object.assign(new Error(`环境 ${id} 唤醒代际已失效`), { code: 'WAKE_ABORTED' });
      }
      const { session, trustedCa } = this.#deps.prepareWakeSession(id, config);
      syncPromise = this.#deps.ensureNetworkSynced?.(id);
      const deferredLoads: DeferredWakeLoad[] = [];
      this.#materialize(id, config, session, trustedCa, syncPromise ? deferredLoads : undefined);
      ownedSpaces = this.#spaces.get(id);
      if (!this.#capacity.promoteToResident(id, runId)) {
        throw Object.assign(new Error(`环境 ${id} 唤醒代际已失效`), { code: 'WAKE_ABORTED' });
      }
      const isCurrent = () => this.#spaces.get(id) === ownedSpaces;
      if (syncPromise) {
        syncHandled = true;
        const onFail = () => {
          if (isCurrent()) this.stop(id, 'wake-network-sync-failed');
        };
        flushDeferredWakeLoads(id, syncPromise, deferredLoads, isCurrent, (e) => this.#deps.store.record(e), onFail);
      }
      this.#tabSnapshot.delete(id);
      this.#dormant.delete(id);
      this.#lastActive.set(id, this.#monoNow());
      this.#recordRuntime(id, 'ready', { retryable: false });
      this.#deps.store.record(makeEvent('env.woken', `${id} 从休眠唤醒`, 'system', id));
      this.#deps.emitBusEvent('env.status', id, { status: 'running', reason: 'wake' });
      this.rememberRunning();
      this.#deps.onChange();
      return true;
    } catch (error) {
      if (!syncHandled) absorbSyncPromiseRejection(id, syncPromise);
      const message = error instanceof Error ? error.message : String(error);
      if (ownedSpaces && this.#spaces.get(id) === ownedSpaces)
        this.#teardownSpaces(id, ownedSpaces, { hibernating: true, skipRememberTabs: true });
      else if (this.#activeRunIds.get(id) === runId) {
        const p = this.#spaces.get(id);
        if (p) this.#teardownSpaces(id, p, { hibernating: true, skipRememberTabs: true });
      }
      if (this.#activeRunIds.get(id) === runId) this.#activeRunIds.delete(id);
      this.#capacity.releaseSlot(id, runId, 'failed', { stage: 'restore', reason: message, fallbackBase: 'dormant' });
      this.#recordRuntime(id, 'failed', {
        fallbackBase: 'dormant',
        failureStage: 'restore',
        reason: message,
        retryable: true,
      });
      this.#deps.onChange();
      throw error;
    } finally {
      this.#waking.delete(id);
    }
  }

  ensureNetworkSynced(id: string): Promise<void> {
    return this.#deps.ensureNetworkSynced?.(id) ?? Promise.resolve();
  }
  protectionReasonOf(id: string): EnvMemoryProtectionReason | undefined {
    if (!this.#spaces.has(id)) return undefined;
    const decision = reclaimDecision(this.reclaimFactsOf(id), 'manual-bulk', this.#monoNow());
    if (decision.allowed) return undefined;
    const reasons = decision.reasons;
    if (reasons.includes('selected-in-ui')) return 'selected';
    if (reasons.includes('active-lease') || reasons.includes('managed-session')) return 'leased';
    if (reasons.includes('pinned')) return 'pinned';
    if (reasons.includes('audio-audible')) return 'audible';
    return 'busy';
  }

  /** 一键休眠所有可安全回收的后台运行中环境（统一走 `pickReclaimCandidates` + 二次复核）。 */
  hibernateBackground(reason = 'manual-batch'): string[] {
    const nowMono = this.#monoNow();
    const facts = [...this.#spaces.keys()].map((id) => this.reclaimFactsOf(id));
    const candidates = pickReclaimCandidates(facts, 'manual-bulk', nowMono);
    const hibernated: string[] = [];
    for (const candidate of candidates) {
      if (this.hibernate(candidate.envId, reason, { trigger: 'manual-bulk' })) {
        hibernated.push(candidate.envId);
      }
    }
    return hibernated;
  }

  /** 立即休眠指定环境（或全部非持权运行中环境）内可安全休眠的非激活标签（统一走 `tabReclaimDecision`）。 */
  sleepIdleTabs(envId?: string): number {
    let slept = 0;
    const nowMono = this.#monoNow();
    const targets = envId ? [envId] : [...this.#spaces.keys()];
    for (const id of targets) {
      const spaces = this.#spaces.get(id);
      if (!spaces) continue;
      const leased = this.#deps.hasLiveLease(id);
      const managedSession = this.#deps.hasManagedSession?.(id) ?? false;
      const inFlightCommands = this.#deps.inFlightCommands?.(id) ?? 0;
      const hasActiveNetSession = this.#deps.isNetBusy(id);
      const envPhase = this.phaseOf(id);
      const isEnvSelected = this.#deps.getSelectedId() === id;
      const isEnvPinned = this.#pinned.has(id);
      if (!envId && (leased || managedSession || inFlightCommands > 0 || isEnvPinned)) continue;
      for (const space of SPACE_IDS) {
        const manager = spaces[space];
        const includeActiveIfHidden = space !== spaces.active && !leased && !managedSession;
        slept += this.#sleepSpaceTabs(manager, {
          envId: id,
          envPhase,
          isEnvSelected,
          isEnvPinned,
          hasActiveLease: leased,
          hasManagedSession: managedSession,
          inFlightCommands,
          hasActiveNetSession,
          includeActiveIfHidden,
          idleThresholdMs: 0,
          nowMono,
        });
      }
    }
    return slept;
  }

  /** 定时扫描：清理过期租约，闲置到点且没在被用的环境进休眠，同时休眠超时的后台非激活标签。 */
  sweepIdle(): void {
    this.#deps.onSweep?.();
    const nowMono = this.#monoNow();
    if (this.#idleMs > 0) {
      const facts = [...this.#spaces.keys()].map((id) => this.reclaimFactsOf(id));
      for (const candidate of pickReclaimCandidates(facts, 'idle', nowMono)) {
        const freshLast = this.lastActiveMonoMs(candidate.envId);
        const idleSec = freshLast !== null ? Math.round((nowMono - freshLast) / 1000) : 0;
        this.hibernate(candidate.envId, `闲置 ${idleSec}s`, { trigger: 'idle' });
      }
    }
    if (this.#tabSleepMs > 0) {
      for (const [id, spaces] of this.#spaces.entries()) {
        const leased = this.#deps.hasLiveLease(id);
        const managedSession = this.#deps.hasManagedSession?.(id) ?? false;
        const inFlightCommands = this.#deps.inFlightCommands?.(id) ?? 0;
        const hasActiveNetSession = this.#deps.isNetBusy(id);
        const envPhase = this.phaseOf(id);
        const isEnvSelected = this.#deps.getSelectedId() === id;
        const isEnvPinned = this.#pinned.has(id);
        if (leased || managedSession || inFlightCommands > 0 || isEnvPinned) continue;
        for (const space of SPACE_IDS) {
          const includeActiveIfHidden = space !== spaces.active;
          this.#sleepSpaceTabs(spaces[space], {
            envId: id,
            envPhase,
            isEnvSelected,
            isEnvPinned,
            hasActiveLease: leased,
            hasManagedSession: managedSession,
            inFlightCommands,
            hasActiveNetSession,
            includeActiveIfHidden,
            idleThresholdMs: this.#tabSleepMs,
            nowMono,
          });
        }
      }
    }
  }

  /**
   * 起新环境之前腾位置：统一经 `pickReclaimCandidates(..., 'lru')` 与销毁前 `reclaimDecision` 二次复核。
   * 绝不因回收失败而回退强停受保护环境。
   */
  evictFor(keep: string): void {
    if (this.#maxRunning <= 0) return;
    while (this.#capacity.snapshot().slots.filter((slot) => slot.envId !== keep).length >= this.#maxRunning) {
      if (!this.#evictOneForCapacity(keep)) break;
    }
  }

  #evictOneForCapacity(requestingEnvId: string): boolean {
    const nowMono = this.#monoNow();
    const facts = [...this.#spaces.keys()].filter((id) => id !== requestingEnvId).map((id) => this.reclaimFactsOf(id));
    const candidates = pickReclaimCandidates(facts, 'lru', nowMono);
    for (const candidate of candidates) {
      const id = candidate.envId;
      if (!reclaimDecision(this.reclaimFactsOf(id), 'lru', this.#monoNow()).allowed) continue;
      if (this.#lruEvictAction === 'hibernate') {
        this.#deps.store.record(
          makeEvent('env.evicted', `${id} 达到并发上限 ${this.#maxRunning}，自动休眠释放内存`, 'system', id),
        );
        if (this.hibernate(id, `LRU 并发上限 ${this.#maxRunning}`, { trigger: 'lru' })) {
          return true;
        }
      } else {
        this.#deps.store.record(
          makeEvent('env.evicted', `${id} 被 LRU 回收（同时运行上限 ${this.#maxRunning}）`, 'system', id),
        );
        this.stop(id, 'evicted');
        return true;
      }
    }
    return false;
  }

  #reclaimExcess(excess: number): void {
    let remaining = excess;
    while (remaining > 0) {
      if (!this.#evictOneForCapacity('')) break;
      remaining -= 1;
    }
  }

  #protectedReasonCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    const nowMono = this.#monoNow();
    for (const id of this.#spaces.keys()) {
      const decision = reclaimDecision(this.reclaimFactsOf(id), 'lru', nowMono);
      if (decision.allowed) continue;
      for (const reason of decision.reasons) {
        counts[reason] = (counts[reason] ?? 0) + 1;
      }
    }
    return counts;
  }

  #sleepSpaceTabs(
    manager: TabManager,
    ctx: {
      envId: string;
      envPhase: EnvRunPhase;
      isEnvSelected: boolean;
      isEnvPinned: boolean;
      hasActiveLease: boolean;
      hasManagedSession: boolean;
      inFlightCommands: number;
      hasActiveNetSession: boolean;
      includeActiveIfHidden: boolean;
      idleThresholdMs: number;
      nowMono: number;
    },
  ): number {
    if (ctx.idleThresholdMs === 0) {
      if (typeof manager.sleep !== 'function') {
        if (this.editDirtinessOf(ctx.envId) !== 'clean') return 0;
        if (ctx.envPhase !== 'ready' || ctx.hasActiveNetSession || ctx.isEnvPinned) return 0;
        return manager.sleepAllInactive?.({ includeActiveIfHidden: ctx.includeActiveIfHidden }) ?? 0;
      }
      return (
        manager.sleepAllInactive?.({
          includeActiveIfHidden: ctx.includeActiveIfHidden,
          envPhase: ctx.envPhase,
          isEnvSelected: false,
          isEnvPinned: ctx.isEnvPinned,
          hasActiveLease: ctx.hasActiveLease,
          hasManagedSession: ctx.hasManagedSession,
          inFlightCommands: ctx.inFlightCommands,
          hasActiveNetSession: ctx.hasActiveNetSession,
        }) ?? 0
      );
    }

    if (typeof manager.sleep !== 'function') {
      if (this.editDirtinessOf(ctx.envId) !== 'clean') return 0;
      if (ctx.envPhase !== 'ready' || ctx.hasActiveNetSession || ctx.isEnvPinned) return 0;
      return (
        manager.sleepIdle?.(ctx.idleThresholdMs, ctx.nowMono, { includeActiveIfHidden: ctx.includeActiveIfHidden }) ?? 0
      );
    }

    let slept = 0;
    const tabs = manager.list();
    for (const tab of tabs) {
      if (tab.sleeping) continue;
      const allowActive = ctx.includeActiveIfHidden;
      const decision = tabReclaimDecision(
        {
          envId: ctx.envId,
          tabId: tab.id,
          envPhase: ctx.envPhase,
          isEnvSelected: false,
          isEnvPinned: ctx.isEnvPinned,
          isActiveTab: tab.active && !allowActive,
          isVisibleInUi: ctx.isEnvSelected && tab.active && !allowActive,
          hasActiveLease: ctx.hasActiveLease,
          hasManagedSession: ctx.hasManagedSession,
          inFlightCommands: ctx.inFlightCommands,
          isAudible: tab.audible,
          isLoading: tab.loading,
          hasActiveNetSession: ctx.hasActiveNetSession,
          editDirtiness: tab.editDirtiness ?? 'clean',
          lastActiveMonoMs: manager.tabLastActiveMonoMs?.(tab.id) ?? this.lastActiveMonoMs(ctx.envId),
          idleThresholdMs: ctx.idleThresholdMs,
        },
        ctx.nowMono,
      );
      if (decision.allowed && manager.sleep(tab.id, { allowActive })) {
        slept += 1;
      }
    }
    return slept;
  }

  #recordRuntime(
    id: string,
    phase: EnvRunPhase,
    extra: Omit<RuntimeMeta, 'revision' | 'since'> = { retryable: false },
  ): void {
    void phase;
    const prev = this.#runMeta.get(id)?.revision ?? 0;
    this.#runMeta.set(id, {
      revision: prev + 1,
      since: new Date(this.#now()).toISOString(),
      ...extra,
    });
  }

  /** 记下「现在哪些环境在跑」，供崩溃恢复用（同步写，退出路径也靠它）。 */
  rememberRunning(): void {
    this.#deps.store.saveRunning({
      running: [...this.#spaces.keys()],
      selected: this.#deps.getSelectedId(),
      dormant: [...this.#dormant],
    });
  }

  /** 把当前标签组写进库（同一组只写一次；`force` 用于停环境/退出前补最后一笔）。 */
  rememberTabs(id: string, options: { force?: boolean } = {}): void {
    if (this.#waking.has(id)) return;
    const spaces = this.#spaces.get(id);
    if (!spaces) return;
    const list = SPACE_IDS.flatMap((space) => spaces[space].list().filter((tab) => tab.url));
    const snapshot = list.map((tab) => `${tab.space}:${tab.active ? '*' : ''}${tab.url}`).join('\n');
    if (!options.force && this.#tabSnapshot.get(id) === snapshot) return;
    this.#tabSnapshot.set(id, snapshot);
    this.#deps.store.saveTabs(
      id,
      list.map((tab) => ({ space: tab.space, url: tab.url, active: tab.active })),
    );
  }

  /**
   * 崩溃恢复：把上次退出时还在跑的环境重新拉起来。
   * 启动前先应用 selected 状态，并按 selected → pinned → others 顺序恢复，避免容量受限时关键环境被普通环境挤占。
   * 起不来的（配置没了 / 代理挂了）只记一条事件就跳过，绝不挡住启动。
   */
  async restoreRunning(ids: string[], selected?: string): Promise<string[]> {
    const uniqueIds = [...new Set(ids)];
    if (selected && this.#deps.store.configFor(selected) && !this.#dormant.has(selected)) {
      this.#deps.selectEnv(selected);
    }
    const ordered = [...uniqueIds].sort((a, b) => {
      const rank = (id: string) => (id === selected ? 0 : this.#pinned.has(id) ? 1 : 2);
      return rank(a) - rank(b);
    });
    const restored: string[] = [];
    for (const id of ordered) {
      // 休眠中的环境不在这里拉起：它会在第一次被用到时由 wake() 透明复活
      if (this.#dormant.has(id)) continue;
      if (!this.#deps.store.configFor(id) || this.#spaces.has(id)) continue;
      try {
        await this.start(id);
        restored.push(id);
        // 若当前选中环境配置为 headed: false，start() 内部不会再挂窗，这里补一次 selectEnv 确保视图挂载
        if (id === selected && this.#spaces.has(id) && this.#deps.store.configFor(id)?.headed === false) {
          this.#deps.selectEnv(id);
        }
      } catch (error) {
        this.#deps.store.record(
          makeEvent('env.restoreFailed', `${id} 恢复失败：${(error as Error).message}`, 'system', id),
        );
      }
    }
    if (selected && !this.#spaces.has(selected) && !this.#dormant.has(selected)) {
      this.#deps.clearSelectedIf(selected);
    }
    return restored;
  }

  shutdown(): void {
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
    this.#deps.destroyAllDevTools();
    for (const id of [...this.#spaces.keys()]) this.stop(id, 'shutdown');
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : Date.now();
  }

  #monoNow(): number {
    if (this.#deps.monoNow) return this.#deps.monoNow();
    if (this.#deps.now) return this.#deps.now();
    return performance.now();
  }

  /**
   * 按标签快照建出真正的 WebContentsView。同步：透明唤醒要塞进所有同步 RPC 入口，
   * 不能把 120 个 case 都改成 await。session / 代理 / 扩展由调用方先准备好。
   */
  #materialize(
    id: string,
    config: EnvironmentConfig,
    ses: Session,
    trustedCa: X509Certificate | undefined,
    deferredLoads?: DeferredWakeLoad[],
  ): Tab | undefined {
    const pending = new EnvPending();
    this.#pending.set(id, pending);
    this.#deps.wireDownloads(ses, id, (envId) => this.#pending.get(envId));

    const spaces: EnvironmentSpaces = {
      person: this.#deps.createSpaceManager(id, 'person', ses, trustedCa, pending),
      agent: this.#deps.createSpaceManager(id, 'agent', ses, trustedCa, pending),
      active: 'person',
    };
    this.#spaces.set(id, spaces);
    this.#deps.attachSessionTelemetry(ses);

    const remembered = this.#deps.store.tabsFor(id).filter((tab) => tab.url);
    let first: Tab | undefined;
    for (const space of SPACE_IDS) {
      const list = remembered.filter((tab) => tab.space === space);
      if (!list.length) continue;
      const activeIndex = Math.max(
        0,
        list.findIndex((tab) => tab.active),
      );
      for (let index = 0; index < list.length; index += 1) {
        const isActive = index === activeIndex;
        const canLazy = this.#lazyRestoreTabs && typeof spaces[space].createSleeping === 'function';
        if (canLazy && (space !== spaces.active || !isActive)) {
          // 惰性恢复：后台标签与未显示 Space 的历史标签仅占位不建渲染进程，切换或操作时透明加载
          spaces[space].createSleeping({
            url: list[index].url,
            activate: isActive,
            materializeIfActive: false,
          });
        } else {
          const url = list[index].url;
          const tab = spaces[space].create({ url, activate: isActive, deferLoad: Boolean(deferredLoads) });
          if (deferredLoads && url) deferredLoads.push({ tab, url });
          first ??= tab;
        }
      }
    }
    // Person Space 始终至少有一个入口；Agent Space 则等 agent 第一次操作时再懒建。
    if (spaces.person.size === 0) {
      const url = config.startUrl ?? this.#deps.newTabUrl(id);
      first = spaces.person.create({ url, deferLoad: Boolean(deferredLoads) });
      if (deferredLoads && url) deferredLoads.push({ tab: first, url });
    }
    return first;
  }

  /** stop 与 hibernate 共用的运行时销毁段。 */
  #teardownSpaces(
    id: string,
    spaces: EnvironmentSpaces,
    options: { hibernating: boolean; skipRememberTabs?: boolean },
  ): void {
    // 停之前记最后一笔：`env stop` / `hibernate` → 再拉起时要把这一组标签开回来；
    // 唤醒或启动失败回滚时跳过，严禁覆盖既有休眠快照
    if (!options.skipRememberTabs) {
      this.rememberTabs(id, { force: true });
    }
    this.#tabSnapshot.delete(id);

    // 先摘网络拦截：session 之后可能被复用，留着 handler 会继续拦真实请求
    this.#deps.detachNet(id);

    if (options.hibernating) this.#hibernating.add(id);
    if (this.#deps.getSelectedId() === id) {
      spaces[spaces.active].detach();
    }
    spaces.person.destroy();
    spaces.agent.destroy();
    this.#deps.closeEnvDevTools(spaces);
    if (options.hibernating) this.#hibernating.delete(id);

    this.#spaces.delete(id);
    this.#deps.clearLeaseAndShield(id);

    // 临时下载区只活到环境停止或休眠（`saveAs` 必须在本脚本内调用）
    this.#pending.delete(id);
    rmSync(path.join(os.tmpdir(), 'warren-downloads', safeEnvKey(id)), { recursive: true, force: true });

    this.#deps.detachTelemetry(id);
  }
}
