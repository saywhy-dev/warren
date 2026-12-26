import { rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Session } from 'electron';
import type { X509Certificate } from 'node:crypto';
import { clearDownloads } from '../browser/downloads.ts';
import { clearCachedSnapshots } from '../browser/ops/diff.ts';
import type { EnvPending } from '../browser/pending.ts';
import { DEFAULT_APP_SETTINGS } from '../domain/settings-defaults.ts';
import { resolveEffectiveSettings, type StartupEnvSnapshot } from '../domain/effective-settings.ts';
import { makeEvent, safeEnvKey, type EnvironmentPatch } from '../domain/environment.ts';
import {
  pickReclaimCandidates,
  reclaimDecision,
  type ReclaimFacts,
  type ReclaimTrigger,
} from '../domain/reclaim-policy.ts';
import { CapacityLedger, type SlotFailureInfo } from './capacity-ledger.ts';
import {
  applyLifecycleLimitsPatch,
  buildConfirmToken,
  buildReclaimFacts,
  commitHibernateEnv,
  computeDirtyEditSeq,
  computeEditDirtiness,
  countDirtyTabs,
  countProtectedReasons,
  evictOneForCapacity,
  resolveProtectionReason,
  runHibernateWithGuard,
  runWakeEnv,
  sleepIdleTabsForHost,
  sweepIdleForHost,
  type LifecycleLimitsPatch,
  type LifecycleReclaimHost,
} from './lifecycle-reclaim.ts';
import {
  collectTabSnapshot,
  removeEnvDirectory,
  runRestoreRunning,
  runRevertPluginConfigs,
  runStartImpl,
  type LifecycleStartHost,
  type RuntimeMetaPatch,
} from './lifecycle-start.ts';
import { waitForLoad } from './wake-sync.ts';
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
  removeSession?: (id: string, options?: { purgeData?: boolean }) => Promise<{ pooled?: boolean } | void>;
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
   * 标签的 `onChanged` 会被标题 / 图标 / 加载态频繁触发，不去重就变成一路写库。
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
  #startHost: LifecycleStartHost;
  #reclaimHost: LifecycleReclaimHost;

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
      evictOne: (requestingEnvId) => evictOneForCapacity(this.#reclaimHost, requestingEnvId),
      getProtectedReasons: () => countProtectedReasons(this.#reclaimHost),
    });
    this.#startHost = this.#buildStartHost();
    this.#reclaimHost = this.#buildReclaimHost();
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

  idleSecondsOf(id: string): number {
    const last = this.lastActiveMonoMs(id);
    if (last === null || !this.#spaces.has(id)) return 0;
    return Math.max(0, Math.round((this.#monoNow() - last) / 1000));
  }

  phaseOf(id: string): EnvRunPhase {
    const slotPhase = this.#capacity.phaseOf(id);
    if (slotPhase !== 'stopped') return slotPhase;
    if (this.#dormant.has(id)) return 'dormant';
    if (this.#spaces.has(id)) return 'ready';
    return 'stopped';
  }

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

  editDirtinessOf(id: string): EditDirtiness {
    return computeEditDirtiness(this.#reclaimHost, id);
  }

  dirtyTabCountOf(id: string): number {
    return countDirtyTabs(this.#reclaimHost, id);
  }

  dirtyEditSeqOf(id: string): number {
    return computeDirtyEditSeq(this.#reclaimHost, id);
  }

  confirmTokenOf(id: string): string {
    return buildConfirmToken(this.#reclaimHost, id);
  }

  reclaimFactsOf(id: string): ReclaimFacts {
    return buildReclaimFacts(this.#reclaimHost, id);
  }

  setLeaseActive(id: string, active: boolean): void {
    const spaces = this.#spaces.get(id);
    if (!spaces) return;
    spaces.person.setLeaseActive?.(active);
    spaces.agent.setLeaseActive?.(active);
  }

  setLimits(limits: LifecycleLimitsPatch): void {
    const { next, maxChanged, throttleChanged } = applyLifecycleLimitsPatch(
      {
        maxRunning: this.#maxRunning,
        idleMs: this.#idleMs,
        tabSleepMs: this.#tabSleepMs,
        lazyRestoreTabs: this.#lazyRestoreTabs,
        throttleBackgroundTabs: this.#throttleBackgroundTabs,
        lruEvictAction: this.#lruEvictAction,
      },
      limits,
    );
    this.#maxRunning = next.maxRunning;
    this.#idleMs = next.idleMs;
    this.#tabSleepMs = next.tabSleepMs;
    this.#lazyRestoreTabs = next.lazyRestoreTabs;
    this.#throttleBackgroundTabs = next.throttleBackgroundTabs;
    this.#lruEvictAction = next.lruEvictAction;
    if (throttleChanged) {
      for (const spaces of this.#spaces.values()) {
        spaces.person.setThrottleBackgroundTabs?.(next.throttleBackgroundTabs);
        spaces.agent.setThrottleBackgroundTabs?.(next.throttleBackgroundTabs);
      }
    }
    if (Array.isArray(limits.pinnedEnvIds)) this.#pinned = new Set(limits.pinnedEnvIds);
    if (maxChanged) {
      this.#capacity.setMaxRunning(this.#maxRunning, (excess) => {
        let remaining = excess;
        while (remaining > 0 && evictOneForCapacity(this.#reclaimHost, '')) remaining -= 1;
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
    const removeResult = this.#deps.removeSession
      ? await this.#deps.removeSession(id, { purgeData: true })
      : (await this.#deps.clearStorageData(id), undefined);
    this.#deps.store.remove(id);
    // 紧接 store.remove 之后立即派发 env.removed，避免后续磁盘 rm 失败导致事件漏发
    this.#deps.emitBusEvent('env.removed', id, { envId: id });
    if (config && !removeResult?.pooled) {
      await removeEnvDirectory(id, config.storagePath, this.#deps.removeDirectory, (e) => this.#deps.store.record(e));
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

  async revertPluginManagedConfigs(pluginId: string, envIds?: ReadonlyArray<string>): Promise<string[]> {
    return runRevertPluginConfigs(
      pluginId,
      (pid, ids) => this.#deps.store.revertPluginManagedConfigs?.(pid, ids) ?? [],
      this.#deps.syncSessionNetwork,
      (e) => this.#deps.store.record(e),
      () => this.#deps.onChange(),
      envIds,
    );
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
    const task = runStartImpl(this.#startHost, id, controller.signal).finally(() => {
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

  stop(id: string, reason = 'stop'): void {
    this.#bumpEpoch(id);
    const hadInflightStart = Boolean(this.#abortInflightStart(id));
    const wasDormant = this.#dormant.delete(id);
    const spaces = this.#spaces.get(id);
    const runId = this.#capacity.activeRunIdOf(id) ?? this.#activeRunIds.get(id) ?? null;
    const finalPhase = reason === 'removed' ? 'removed' : 'stopped';
    if (!spaces) {
      if (hadInflightStart || runId) this.#deps.detachNet(id);
      if (runId) {
        this.#capacity.releaseSlot(id, runId, finalPhase);
        this.#activeRunIds.delete(id);
      } else {
        this.#capacity.markInactivePhase(id, finalPhase);
      }
      if (finalPhase === 'removed') this.#runMeta.delete(id);
      else this.#recordRuntime(id, 'stopped', { retryable: false });
      if (wasDormant) this.#deps.emitBusEvent('env.status', id, { status: 'stopped', reason });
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
    if (finalPhase === 'removed') this.#runMeta.delete(id);
    else this.#recordRuntime(id, 'stopped', { retryable: false });

    this.#deps.store.record(makeEvent('environment.stopped', `environment ${id} stopped`, 'human', id));
    this.#deps.emitBusEvent('env.status', id, { status: 'stopped', reason });
    this.rememberRunning();
    this.#deps.onChange();
  }

  hibernateWithGuard(
    id: string,
    reason = 'manual',
    options: { discardUnsaved?: boolean; confirmToken?: string } = {},
  ): HibernateGuardResult {
    return runHibernateWithGuard(this.#reclaimHost, id, reason, options);
  }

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
      commitHibernateEnv(this.#reclaimHost, id, spaces, reason);
      return true;
    }
    return this.hibernateWithGuard(id, reason, { discardUnsaved: options.discardUnsaved }).ok;
  }

  wake(id: string): boolean {
    return runWakeEnv(this.#reclaimHost, id);
  }

  ensureNetworkSynced(id: string): Promise<void> {
    return this.#deps.ensureNetworkSynced?.(id) ?? Promise.resolve();
  }

  protectionReasonOf(id: string): EnvMemoryProtectionReason | undefined {
    return resolveProtectionReason(this.#reclaimHost, id);
  }

  hibernateBackground(reason = 'manual-batch'): string[] {
    const nowMono = this.#monoNow();
    const facts = [...this.#spaces.keys()].map((id) => this.reclaimFactsOf(id));
    const candidates = pickReclaimCandidates(facts, 'manual-bulk', nowMono);
    const hibernated: string[] = [];
    for (const candidate of candidates) {
      if (this.hibernate(candidate.envId, reason, { trigger: 'manual-bulk' })) hibernated.push(candidate.envId);
    }
    return hibernated;
  }

  sleepIdleTabs(envId?: string): number {
    return sleepIdleTabsForHost(this.#reclaimHost, envId);
  }

  sweepIdle(): void {
    sweepIdleForHost(this.#reclaimHost);
  }

  evictFor(keep: string): void {
    if (this.#maxRunning <= 0) return;
    while (this.#capacity.snapshot().slots.filter((slot) => slot.envId !== keep).length >= this.#maxRunning) {
      if (!evictOneForCapacity(this.#reclaimHost, keep)) break;
    }
  }

  rememberRunning(): void {
    this.#deps.store.saveRunning({
      running: [...this.#spaces.keys()],
      selected: this.#deps.getSelectedId(),
      dormant: [...this.#dormant],
    });
  }

  rememberTabs(id: string, options: { force?: boolean } = {}): void {
    if (this.#waking.has(id)) return;
    const spaces = this.#spaces.get(id);
    if (!spaces) return;
    const { list, snapshot } = collectTabSnapshot(spaces);
    if (!options.force && this.#tabSnapshot.get(id) === snapshot) return;
    this.#tabSnapshot.set(id, snapshot);
    this.#deps.store.saveTabs(id, list);
  }

  async restoreRunning(ids: string[], selected?: string): Promise<string[]> {
    return runRestoreRunning(
      {
        hasConfig: (id) => Boolean(this.#deps.store.configFor(id)),
        isHeadedFalse: (id) => this.#deps.store.configFor(id)?.headed === false,
        isDormant: (id) => this.#dormant.has(id),
        hasSpaces: (id) => this.#spaces.has(id),
        isPinned: (id) => this.#pinned.has(id),
        selectEnv: (id) => this.#deps.selectEnv(id),
        clearSelectedIf: (id) => this.#deps.clearSelectedIf(id),
        start: (id) => this.start(id),
        recordEvent: (event) => this.#deps.store.record(event),
      },
      ids,
      selected,
    );
  }

  shutdown(): void {
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
    this.#deps.destroyAllDevTools();
    for (const id of [...this.#spaces.keys()]) this.stop(id, 'shutdown');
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
    if (controller && !controller.signal.aborted) controller.abort();
    return inflight;
  }

  #recordRuntime(id: string, phase: EnvRunPhase, extra: RuntimeMetaPatch = { retryable: false }): void {
    void phase;
    const prev = this.#runMeta.get(id)?.revision ?? 0;
    this.#runMeta.set(id, { revision: prev + 1, since: new Date(this.#now()).toISOString(), ...extra });
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : Date.now();
  }

  #monoNow(): number {
    if (this.#deps.monoNow) return this.#deps.monoNow();
    if (this.#deps.now) return this.#deps.now();
    return performance.now();
  }

  #teardownSpaces(
    id: string,
    spaces: EnvironmentSpaces,
    options: { hibernating: boolean; skipRememberTabs?: boolean },
  ): void {
    if (!options.skipRememberTabs) this.rememberTabs(id, { force: true });
    this.#tabSnapshot.delete(id);
    // 先摘网络拦截：session 之后可能被复用
    this.#deps.detachNet(id);
    if (options.hibernating) this.#hibernating.add(id);
    if (this.#deps.getSelectedId() === id) spaces[spaces.active].detach();
    spaces.person.destroy();
    spaces.agent.destroy();
    this.#deps.closeEnvDevTools(spaces);
    if (options.hibernating) this.#hibernating.delete(id);
    this.#spaces.delete(id);
    this.#deps.clearLeaseAndShield(id);
    this.#pending.delete(id);
    rmSync(path.join(os.tmpdir(), 'warren-downloads', safeEnvKey(id)), { recursive: true, force: true });
    this.#deps.detachTelemetry(id);
  }

  #buildStartHost(): LifecycleStartHost {
    return {
      getConfig: (id) => this.#deps.store.configFor(id),
      decorate: (env) => this.#deps.decorate(env),
      hasSpaces: (id) => this.#spaces.has(id),
      getSpaces: (id) => this.#spaces.get(id),
      setSpaces: (id, spaces) => this.#spaces.set(id, spaces),
      setPending: (id, pending) => this.#pending.set(id, pending),
      getPending: (id) => this.#pending.get(id),
      isDormant: (id) => this.#dormant.has(id),
      deleteDormant: (id) => this.#dormant.delete(id),
      getEpoch: (id) => this.#epoch.get(id) ?? 0,
      hasInflightStart: (id) => this.#starting.has(id),
      getActiveRunId: (id) => this.#activeRunIds.get(id),
      setActiveRunId: (id, runId) => this.#activeRunIds.set(id, runId),
      deleteActiveRunIdIf: (id, runId) => {
        if (this.#activeRunIds.get(id) === runId) this.#activeRunIds.delete(id);
      },
      addWaking: (id) => this.#waking.add(id),
      deleteWaking: (id) => this.#waking.delete(id),
      setLastActiveMono: (id, monoMs) => this.#lastActive.set(id, monoMs),
      monoNow: () => this.#monoNow(),
      recordRuntime: (id, phase, extra) => this.#recordRuntime(id, phase, extra),
      capacity: this.#capacity,
      ensureDirectory: (dir) =>
        this.#deps.ensureDirectory ? this.#deps.ensureDirectory(dir) : mkdir(dir, { recursive: true }).then(() => {}),
      prepareSession: (id, config) => this.#deps.prepareSession(id, config),
      wireDownloads: (ses, envId, pendingFor) => this.#deps.wireDownloads(ses, envId, pendingFor),
      attachSessionTelemetry: (ses) => this.#deps.attachSessionTelemetry(ses),
      createSpaceManager: (id, space, ses, trustedCa, pending) =>
        this.#deps.createSpaceManager(id, space, ses, trustedCa, pending),
      tabsFor: (id) => this.#deps.store.tabsFor(id),
      newTabUrl: (id) => this.#deps.newTabUrl(id),
      isLazyRestoreTabs: () => this.#lazyRestoreTabs,
      waitForInitialLoad: (tab, timeoutMs) => (this.#deps.waitForInitialLoad ?? waitForLoad)(tab, timeoutMs),
      detachNet: (id) => this.#deps.detachNet(id),
      teardownSpaces: (id, spaces, options) => this.#teardownSpaces(id, spaces, options),
      recordEvent: (event) => this.#deps.store.record(event),
      emitEnvStatus: (id, status, reason) => this.#deps.emitBusEvent('env.status', id, { status, reason }),
      selectEnv: (id) => this.#deps.selectEnv(id),
      rememberRunning: () => this.rememberRunning(),
      onChange: () => this.#deps.onChange(),
    };
  }

  #buildReclaimHost(): LifecycleReclaimHost {
    return {
      getConfig: (id) => this.#deps.store.configFor(id),
      getSpaces: (id) => this.#spaces.get(id),
      getSpacesIds: () => [...this.#spaces.keys()],
      getSpacesEntries: () => [...this.#spaces.entries()],
      isDormant: (id) => this.#dormant.has(id),
      addDormant: (id) => this.#dormant.add(id),
      deleteDormant: (id) => this.#dormant.delete(id),
      hasInflightStart: (id) => this.#starting.has(id),
      bumpEpoch: (id) => this.#bumpEpoch(id),
      getActiveRunId: (id) => this.#activeRunIds.get(id),
      setActiveRunId: (id, runId) => this.#activeRunIds.set(id, runId),
      deleteActiveRunIdIf: (id, runId) => {
        if (this.#activeRunIds.get(id) === runId) this.#activeRunIds.delete(id);
      },
      deleteActiveRunId: (id) => this.#activeRunIds.delete(id),
      addWaking: (id) => this.#waking.add(id),
      deleteWaking: (id) => this.#waking.delete(id),
      clearTabSnapshot: (id) => this.#tabSnapshot.delete(id),
      lastActiveMonoMs: (id) => this.lastActiveMonoMs(id),
      setLastActiveMono: (id, monoMs) => this.#lastActive.set(id, monoMs),
      deleteLastActive: (id) => this.#lastActive.delete(id),
      monoNow: () => this.#monoNow(),
      getIdleMs: () => this.#idleMs,
      getTabSleepMs: () => this.#tabSleepMs,
      getMaxRunning: () => this.#maxRunning,
      getLruEvictAction: () => this.#lruEvictAction,
      phaseOf: (id) => this.phaseOf(id),
      isPinned: (id) => this.#pinned.has(id),
      getSelectedId: () => this.#deps.getSelectedId(),
      hasLiveLease: (id) => this.#deps.hasLiveLease(id),
      hasManagedSession: (id) => this.#deps.hasManagedSession?.(id) ?? false,
      inFlightCommands: (id) => this.#deps.inFlightCommands?.(id) ?? 0,
      isNetBusy: (id) => this.#deps.isNetBusy(id),
      recordRuntime: (id, phase, extra) => this.#recordRuntime(id, phase, extra),
      capacity: this.#capacity,
      startHost: this.#startHost,
      prepareWakeSession: (id, config) => this.#deps.prepareWakeSession(id, config),
      ensureNetworkSynced: this.#deps.ensureNetworkSynced ? (id) => this.#deps.ensureNetworkSynced!(id) : undefined,
      teardownSpaces: (id, spaces, options) => this.#teardownSpaces(id, spaces, options),
      stop: (id, reason) => this.stop(id, reason),
      hibernate: (id, reason, options) => this.hibernate(id, reason, options),
      recordEvent: (event) => this.#deps.store.record(event),
      emitEnvStatus: (id, status, reason) => this.#deps.emitBusEvent('env.status', id, { status, reason }),
      rememberRunning: () => this.rememberRunning(),
      onChange: () => this.#deps.onChange(),
      onSweep: this.#deps.onSweep ? () => this.#deps.onSweep?.() : undefined,
    };
  }
}
