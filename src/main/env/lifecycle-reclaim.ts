import type { X509Certificate } from 'node:crypto';
import type { Session } from 'electron';
import { makeEvent } from '../domain/environment.ts';
import {
  pickReclaimCandidates,
  reclaimDecision,
  tabReclaimDecision,
  type ReclaimFacts,
  type ReclaimTrigger,
} from '../domain/reclaim-policy.ts';
import type { CapacityLedger } from './capacity-ledger.ts';
import { materializeEnvironmentSpaces, type LifecycleStartHost, type RuntimeMetaPatch } from './lifecycle-start.ts';
import { absorbSyncPromiseRejection, flushDeferredWakeLoads, type DeferredWakeLoad } from './wake-sync.ts';
import type { TabManager } from '../tabs.ts';
import type {
  EditDirtiness,
  EnvMemoryProtectionReason,
  EnvRunPhase,
  EnvironmentConfig,
  LruEvictAction,
  SpaceId,
} from '../../shared/types.ts';
import type { EnvironmentSpaces, HibernateGuardResult } from './lifecycle.ts';

const SPACE_IDS: readonly SpaceId[] = ['person', 'agent'];

export interface LifecycleReclaimHost {
  getConfig: (id: string) => EnvironmentConfig | undefined;
  getSpaces: (id: string) => EnvironmentSpaces | undefined;
  getSpacesIds: () => string[];
  getSpacesEntries: () => Array<[string, EnvironmentSpaces]>;
  isDormant: (id: string) => boolean;
  addDormant: (id: string) => void;
  deleteDormant: (id: string) => void;
  hasInflightStart: (id: string) => boolean;
  bumpEpoch: (id: string) => number;
  getActiveRunId: (id: string) => string | undefined;
  setActiveRunId: (id: string, runId: string) => void;
  deleteActiveRunIdIf: (id: string, runId: string) => void;
  deleteActiveRunId: (id: string) => void;
  addWaking: (id: string) => void;
  deleteWaking: (id: string) => void;
  clearTabSnapshot: (id: string) => void;
  lastActiveMonoMs: (id: string) => number | null;
  setLastActiveMono: (id: string, monoMs: number) => void;
  deleteLastActive: (id: string) => void;
  monoNow: () => number;
  getIdleMs: () => number;
  getTabSleepMs: () => number;
  getMaxRunning: () => number;
  getLruEvictAction: () => LruEvictAction;
  phaseOf: (id: string) => EnvRunPhase;
  isPinned: (id: string) => boolean;
  getSelectedId: () => string | undefined;
  hasLiveLease: (id: string) => boolean;
  hasManagedSession: (id: string) => boolean;
  inFlightCommands: (id: string) => number;
  isNetBusy: (id: string) => boolean;
  recordRuntime: (id: string, phase: EnvRunPhase, extra: RuntimeMetaPatch) => void;
  capacity: CapacityLedger;
  startHost: LifecycleStartHost;
  prepareWakeSession: (
    id: string,
    config: EnvironmentConfig,
  ) => { session: Session; trustedCa: X509Certificate | undefined };
  ensureNetworkSynced?: (id: string) => Promise<void>;
  teardownSpaces: (
    id: string,
    spaces: EnvironmentSpaces,
    options: { hibernating: boolean; skipRememberTabs?: boolean },
  ) => void;
  stop: (id: string, reason: string) => void;
  hibernate: (id: string, reason?: string, options?: { discardUnsaved?: boolean; trigger?: ReclaimTrigger }) => boolean;
  recordEvent: (event: ReturnType<typeof makeEvent>) => void;
  emitEnvStatus: (id: string, status: 'running' | 'dormant', reason: string) => void;
  rememberRunning: () => void;
  onChange: () => void;
  onSweep?: () => void;
}

export function computeEditDirtiness(host: LifecycleReclaimHost, id: string): EditDirtiness {
  const spaces = host.getSpaces(id);
  if (!spaces) return 'clean';
  const tabs = SPACE_IDS.flatMap((space) => spaces[space].list());
  if (tabs.some((tab) => tab.editDirtiness === 'edited')) return 'edited';
  if (tabs.some((tab) => tab.editDirtiness === 'unknown')) return 'unknown';
  return 'clean';
}

export function countDirtyTabs(host: LifecycleReclaimHost, id: string): number {
  const spaces = host.getSpaces(id);
  if (!spaces) return 0;
  const tabs = SPACE_IDS.flatMap((space) => spaces[space].list());
  return tabs.filter((tab) => tab.editDirtiness === 'edited' || tab.editDirtiness === 'unknown').length;
}

export function computeDirtyEditSeq(host: LifecycleReclaimHost, id: string): number {
  const spaces = host.getSpaces(id);
  if (!spaces) return 0;
  let total = 0;
  for (const space of SPACE_IDS) {
    const manager = spaces[space];
    for (const tab of manager.list()) {
      if (tab.editDirtiness === 'edited' || tab.editDirtiness === 'unknown') {
        total += typeof manager.editSeqOf === 'function' ? manager.editSeqOf(tab.id) : 0;
      }
    }
  }
  return total;
}

/** 生成与环境运行代际及当前脏标签集合签名绑定的确定性确认令牌（彻底防跨标签一清一脏和值碰撞）。 */
export function buildConfirmToken(host: LifecycleReclaimHost, id: string): string {
  const runId = host.capacity.activeRunIdOf(id) ?? host.getActiveRunId(id) ?? 'none';
  const spaces = host.getSpaces(id);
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

export function buildReclaimFacts(host: LifecycleReclaimHost, id: string): ReclaimFacts {
  const spaces = host.getSpaces(id);
  const tabs = spaces ? SPACE_IDS.flatMap((space) => spaces[space].list()) : [];
  const liveTabs = tabs.filter((tab) => !tab.sleeping);
  return {
    envId: id,
    phase: host.phaseOf(id),
    lastActiveMonoMs: host.lastActiveMonoMs(id),
    idleThresholdMs: host.getIdleMs(),
    isSelected: host.getSelectedId() === id,
    isPinned: host.isPinned(id),
    hasActiveLease: host.hasLiveLease(id),
    hasManagedSession: host.hasManagedSession(id),
    inFlightCommands: host.inFlightCommands(id),
    isAudible: liveTabs.some((tab) => tab.audible),
    isAnyActiveTabLoading: liveTabs.some((tab) => tab.loading),
    hasActiveNetSession: host.isNetBusy(id),
    dirtyTabStates: tabs.map((tab) => tab.editDirtiness ?? 'clean'),
  };
}

export function resolveProtectionReason(host: LifecycleReclaimHost, id: string): EnvMemoryProtectionReason | undefined {
  if (!host.getSpaces(id)) return undefined;
  const decision = reclaimDecision(buildReclaimFacts(host, id), 'manual-bulk', host.monoNow());
  if (decision.allowed) return undefined;
  const reasons = decision.reasons;
  if (reasons.includes('selected-in-ui')) return 'selected';
  if (reasons.includes('active-lease') || reasons.includes('managed-session')) return 'leased';
  if (reasons.includes('pinned')) return 'pinned';
  if (reasons.includes('audio-audible')) return 'audible';
  return 'busy';
}

export function commitHibernateEnv(
  host: LifecycleReclaimHost,
  id: string,
  spaces: EnvironmentSpaces,
  reason: string,
): void {
  host.bumpEpoch(id);
  const runId = host.capacity.activeRunIdOf(id) ?? host.getActiveRunId(id) ?? null;
  if (runId) {
    host.capacity.beginExit(id, runId, 'hibernating');
    host.recordRuntime(id, 'hibernating', { fallbackBase: 'dormant', retryable: false });
  }

  host.teardownSpaces(id, spaces, { hibernating: true });
  host.addDormant(id);
  host.deleteLastActive(id);
  if (runId) {
    host.capacity.releaseSlot(id, runId, 'dormant');
    host.deleteActiveRunId(id);
  }
  host.recordRuntime(id, 'dormant', { fallbackBase: 'dormant', retryable: false });

  host.recordEvent(makeEvent('env.dormant', `${id} 进入休眠（${reason}）`, 'system', id));
  host.emitEnvStatus(id, 'dormant', reason);
  host.rememberRunning();
  host.onChange();
}

export function runHibernateWithGuard(
  host: LifecycleReclaimHost,
  id: string,
  reason = 'manual',
  options: { discardUnsaved?: boolean; confirmToken?: string } = {},
): HibernateGuardResult {
  const spaces = host.getSpaces(id);
  if (!spaces || host.isDormant(id)) return { ok: false };
  if (host.getSelectedId() === id) return { ok: false, blockedReason: 'selected-in-ui' };
  if (host.hasLiveLease(id) || host.hasManagedSession(id)) {
    return { ok: false, blockedReason: 'active-lease' };
  }
  const dirtyTabCount = countDirtyTabs(host, id);
  if (dirtyTabCount > 0) {
    const latestToken = buildConfirmToken(host, id);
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
  commitHibernateEnv(host, id, spaces, reason);
  return { ok: true };
}

/**
 * 透明唤醒：同步经 `CapacityLedger.tryAcquireSlotSync` 预留槽位并按标签快照恢复视图。
 * 完整保留 v2.1-Δ0 `wake-sync` 网络同步屏障与唤醒失败自动 `stop(id, 'wake-network-sync-failed')` 回滚。
 */
export function runWakeEnv(host: LifecycleReclaimHost, id: string): boolean {
  if (!host.isDormant(id) || host.getSpaces(id) || host.hasInflightStart(id)) return false;
  const config = host.getConfig(id);
  if (!config) {
    host.deleteDormant(id);
    return false;
  }
  const acquired = host.capacity.tryAcquireSlotSync(id, 'wake', (reqId) => evictOneForCapacity(host, reqId));
  if (!acquired.ok) throw acquired.error;

  const runId = acquired.lease.runId;
  host.setActiveRunId(id, runId);
  host.recordRuntime(id, 'waking', { fallbackBase: 'dormant', retryable: false });

  let ownedSpaces: EnvironmentSpaces | undefined;
  let syncPromise: Promise<void> | undefined;
  let syncHandled = false;
  // #waking 保护必须覆盖整个唤醒、#materialize 以及异常回滚结束之后，严禁覆盖原 dormant 标签快照
  host.addWaking(id);
  try {
    if (host.capacity.activeRunIdOf(id) !== runId) {
      throw Object.assign(new Error(`环境 ${id} 唤醒代际已失效`), { code: 'WAKE_ABORTED' });
    }
    const { session, trustedCa } = host.prepareWakeSession(id, config);
    syncPromise = host.ensureNetworkSynced?.(id);
    const deferredLoads: DeferredWakeLoad[] = [];
    materializeEnvironmentSpaces(
      host.startHost,
      id,
      config,
      session,
      trustedCa,
      syncPromise ? deferredLoads : undefined,
    );
    ownedSpaces = host.getSpaces(id);
    if (!host.capacity.promoteToResident(id, runId)) {
      throw Object.assign(new Error(`环境 ${id} 唤醒代际已失效`), { code: 'WAKE_ABORTED' });
    }
    const isCurrent = () => host.getSpaces(id) === ownedSpaces;
    if (syncPromise) {
      syncHandled = true;
      const onFail = () => {
        if (isCurrent()) host.stop(id, 'wake-network-sync-failed');
      };
      flushDeferredWakeLoads(id, syncPromise, deferredLoads, isCurrent, (e) => host.recordEvent(e), onFail);
    }
    host.clearTabSnapshot(id);
    host.deleteDormant(id);
    host.setLastActiveMono(id, host.monoNow());
    host.recordRuntime(id, 'ready', { retryable: false });
    host.recordEvent(makeEvent('env.woken', `${id} 从休眠唤醒`, 'system', id));
    host.emitEnvStatus(id, 'running', 'wake');
    host.rememberRunning();
    host.onChange();
    return true;
  } catch (error) {
    if (!syncHandled) absorbSyncPromiseRejection(id, syncPromise);
    const message = error instanceof Error ? error.message : String(error);
    if (ownedSpaces && host.getSpaces(id) === ownedSpaces) {
      host.teardownSpaces(id, ownedSpaces, { hibernating: true, skipRememberTabs: true });
    } else if (host.getActiveRunId(id) === runId) {
      const p = host.getSpaces(id);
      if (p) host.teardownSpaces(id, p, { hibernating: true, skipRememberTabs: true });
    }
    host.deleteActiveRunIdIf(id, runId);
    host.capacity.releaseSlot(id, runId, 'failed', { stage: 'restore', reason: message, fallbackBase: 'dormant' });
    host.recordRuntime(id, 'failed', {
      fallbackBase: 'dormant',
      failureStage: 'restore',
      reason: message,
      retryable: true,
    });
    host.onChange();
    throw error;
  } finally {
    host.deleteWaking(id);
  }
}

export function evictOneForCapacity(host: LifecycleReclaimHost, requestingEnvId: string): boolean {
  const nowMono = host.monoNow();
  const facts = host
    .getSpacesIds()
    .filter((id) => id !== requestingEnvId)
    .map((id) => buildReclaimFacts(host, id));
  const candidates = pickReclaimCandidates(facts, 'lru', nowMono);
  const maxRunning = host.getMaxRunning();
  const lruAction = host.getLruEvictAction();
  for (const candidate of candidates) {
    const id = candidate.envId;
    if (!reclaimDecision(buildReclaimFacts(host, id), 'lru', host.monoNow()).allowed) continue;
    if (lruAction === 'hibernate') {
      host.recordEvent(makeEvent('env.evicted', `${id} 达到并发上限 ${maxRunning}，自动休眠释放内存`, 'system', id));
      if (host.hibernate(id, `LRU 并发上限 ${maxRunning}`, { trigger: 'lru' })) return true;
    } else {
      host.recordEvent(makeEvent('env.evicted', `${id} 被 LRU 回收（同时运行上限 ${maxRunning}）`, 'system', id));
      host.stop(id, 'evicted');
      return true;
    }
  }
  return false;
}

export function countProtectedReasons(host: LifecycleReclaimHost): Record<string, number> {
  const counts: Record<string, number> = {};
  const nowMono = host.monoNow();
  for (const id of host.getSpacesIds()) {
    const decision = reclaimDecision(buildReclaimFacts(host, id), 'lru', nowMono);
    if (decision.allowed) continue;
    for (const reason of decision.reasons) {
      counts[reason] = (counts[reason] ?? 0) + 1;
    }
  }
  return counts;
}

function sleepSpaceTabs(
  host: LifecycleReclaimHost,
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
      if (computeEditDirtiness(host, ctx.envId) !== 'clean') return 0;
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
    if (computeEditDirtiness(host, ctx.envId) !== 'clean') return 0;
    if (ctx.envPhase !== 'ready' || ctx.hasActiveNetSession || ctx.isEnvPinned) return 0;
    return (
      manager.sleepIdle?.(ctx.idleThresholdMs, ctx.nowMono, { includeActiveIfHidden: ctx.includeActiveIfHidden }) ?? 0
    );
  }
  let slept = 0;
  for (const tab of manager.list()) {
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
        lastActiveMonoMs: manager.tabLastActiveMonoMs?.(tab.id) ?? host.lastActiveMonoMs(ctx.envId),
        idleThresholdMs: ctx.idleThresholdMs,
      },
      ctx.nowMono,
    );
    if (decision.allowed && manager.sleep(tab.id, { allowActive })) slept += 1;
  }
  return slept;
}

export function sleepIdleTabsForHost(host: LifecycleReclaimHost, envId?: string): number {
  let slept = 0;
  const nowMono = host.monoNow();
  const targets = envId ? [envId] : host.getSpacesIds();
  for (const id of targets) {
    const spaces = host.getSpaces(id);
    if (!spaces) continue;
    const leased = host.hasLiveLease(id);
    const managedSession = host.hasManagedSession(id);
    const inFlightCommands = host.inFlightCommands(id);
    const hasActiveNetSession = host.isNetBusy(id);
    const envPhase = host.phaseOf(id);
    const isEnvSelected = host.getSelectedId() === id;
    const isEnvPinned = host.isPinned(id);
    if (!envId && (leased || managedSession || inFlightCommands > 0 || isEnvPinned)) continue;
    for (const space of SPACE_IDS) {
      slept += sleepSpaceTabs(host, spaces[space], {
        envId: id,
        envPhase,
        isEnvSelected,
        isEnvPinned,
        hasActiveLease: leased,
        hasManagedSession: managedSession,
        inFlightCommands,
        hasActiveNetSession,
        includeActiveIfHidden: space !== spaces.active && !leased && !managedSession,
        idleThresholdMs: 0,
        nowMono,
      });
    }
  }
  return slept;
}

export interface LifecycleLimitsPatch {
  maxRunning?: number;
  idleMinutes?: number;
  idleMs?: number;
  tabSleepMinutes?: number;
  lazyRestoreTabs?: boolean;
  throttleBackgroundTabs?: boolean;
  lruEvictAction?: LruEvictAction;
  pinnedEnvIds?: string[];
}

export interface LifecycleLimitsState {
  maxRunning: number;
  idleMs: number;
  tabSleepMs: number;
  lazyRestoreTabs: boolean;
  throttleBackgroundTabs: boolean;
  lruEvictAction: LruEvictAction;
}

export function applyLifecycleLimitsPatch(
  current: LifecycleLimitsState,
  limits: LifecycleLimitsPatch,
): { next: LifecycleLimitsState; maxChanged: boolean; throttleChanged: boolean } {
  let maxChanged = false;
  let throttleChanged = false;
  const next: LifecycleLimitsState = { ...current };
  if (limits.maxRunning !== undefined && Number.isFinite(limits.maxRunning)) {
    const normalized = Math.max(0, Math.floor(limits.maxRunning));
    if (normalized !== next.maxRunning) {
      next.maxRunning = normalized;
      maxChanged = true;
    }
  }
  if (limits.idleMs !== undefined && Number.isFinite(limits.idleMs)) {
    next.idleMs = Math.max(0, Math.floor(limits.idleMs));
  } else if (limits.idleMinutes !== undefined && Number.isFinite(limits.idleMinutes)) {
    next.idleMs = Math.max(0, Math.min(240, Math.floor(limits.idleMinutes))) * 60_000;
  }
  if (limits.tabSleepMinutes !== undefined && Number.isFinite(limits.tabSleepMinutes)) {
    next.tabSleepMs = Math.max(0, Math.min(240, Math.floor(limits.tabSleepMinutes))) * 60_000;
  }
  if (typeof limits.lazyRestoreTabs === 'boolean') next.lazyRestoreTabs = limits.lazyRestoreTabs;
  if (typeof limits.throttleBackgroundTabs === 'boolean') {
    next.throttleBackgroundTabs = limits.throttleBackgroundTabs;
    throttleChanged = true;
  }
  if (limits.lruEvictAction === 'hibernate' || limits.lruEvictAction === 'stop') {
    next.lruEvictAction = limits.lruEvictAction;
  }
  return { next, maxChanged, throttleChanged };
}

export function sweepIdleForHost(host: LifecycleReclaimHost): void {
  host.onSweep?.();
  const nowMono = host.monoNow();
  if (host.getIdleMs() > 0) {
    const facts = host.getSpacesIds().map((id) => buildReclaimFacts(host, id));
    for (const candidate of pickReclaimCandidates(facts, 'idle', nowMono)) {
      const freshLast = host.lastActiveMonoMs(candidate.envId);
      const idleSec = freshLast !== null ? Math.round((nowMono - freshLast) / 1000) : 0;
      host.hibernate(candidate.envId, `闲置 ${idleSec}s`, { trigger: 'idle' });
    }
  }
  const tabSleepMs = host.getTabSleepMs();
  if (tabSleepMs > 0) {
    for (const [id, spaces] of host.getSpacesEntries()) {
      const leased = host.hasLiveLease(id);
      const managedSession = host.hasManagedSession(id);
      const inFlightCommands = host.inFlightCommands(id);
      const hasActiveNetSession = host.isNetBusy(id);
      const envPhase = host.phaseOf(id);
      const isEnvSelected = host.getSelectedId() === id;
      const isEnvPinned = host.isPinned(id);
      if (leased || managedSession || inFlightCommands > 0 || isEnvPinned) continue;
      for (const space of SPACE_IDS) {
        sleepSpaceTabs(host, spaces[space], {
          envId: id,
          envPhase,
          isEnvSelected,
          isEnvPinned,
          hasActiveLease: leased,
          hasManagedSession: managedSession,
          inFlightCommands,
          hasActiveNetSession,
          includeActiveIfHidden: space !== spaces.active,
          idleThresholdMs: tabSleepMs,
          nowMono,
        });
      }
    }
  }
}
