import { renewLease } from '../domain/environment.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import { redactShieldText } from '../ui/input-shield-view.ts';
import type {
  AgentControlState,
  AgentSessionState,
  ControlEndedSummary,
  ControlOwner,
  ControlSummary,
  Environment,
  SpaceId,
  TabRef,
} from '../../shared/types.ts';
import { buildActiveLeaseBusyError, type LeaseHandle } from './lease-errors.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;

export interface PendingApprovalEntry {
  label?: string;
  action?: string;
  startedAt: number;
  resolve?: () => void;
  reject?: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ControlSummaryInput {
  now: number;
  longInactiveMs: number;
  controlMode: 'ask' | 'auto';
  hasInFlightCommand: boolean;
  isHumanTakeover: boolean;
  lease?: { owner: ControlOwner; label?: string; sessionId?: string };
  session?: AgentSessionState;
  lastEndedSummary?: ControlEndedSummary;
  pendingApproval?: PendingApprovalEntry;
}

/** 纯函数派生环境控制权与托管会话唯一单源摘要。 */
export function deriveControlSummary(input: ControlSummaryInput): ControlSummary {
  const { lease, session, lastEndedSummary, pendingApproval, now } = input;
  const endedPart = lastEndedSummary ? { lastEndedSummary: { ...lastEndedSummary } } : {};

  if (pendingApproval) {
    return {
      state: 'awaiting-approval',
      writeOwner: lease?.owner ?? 'none',
      ...(pendingApproval.label ? { callerLabel: pendingApproval.label } : {}),
      ...(pendingApproval.action ? { currentOrLastAction: pendingApproval.action } : {}),
      startedAt: pendingApproval.startedAt,
      ...endedPart,
      canAgentRecover: 'needs-approval',
    };
  }

  if (lease?.owner === 'human' || input.isHumanTakeover) {
    return {
      state: 'human-takeover',
      writeOwner: lease ? lease.owner : 'none',
      callerLabel: lease?.label ?? 'human',
      ...endedPart,
      canAgentRecover: input.controlMode === 'auto' ? 'auto' : 'blocked-by-takeover',
    };
  }

  if (lease?.owner === 'agent') {
    const state: AgentControlState = input.hasInFlightCommand ? 'acting' : 'locked-standby';
    const inactiveMs = session ? Math.max(0, now - session.lastActivityAt) : 0;
    const callerLabel = lease.label ?? session?.label;
    const sessionId = session?.sessionId ?? lease.sessionId;
    return {
      state,
      ...(sessionId ? { sessionId } : {}),
      writeOwner: 'agent',
      ...(callerLabel ? { callerLabel } : {}),
      ...(session?.lastAction ? { currentOrLastAction: session.lastAction } : {}),
      ...(session?.startedAt !== undefined ? { startedAt: session.startedAt } : {}),
      ...(session?.lastActivityAt !== undefined ? { lastActivityAt: session.lastActivityAt } : {}),
      inactiveMs,
      isLongInactive: false,
      ...endedPart,
      canAgentRecover: 'auto',
    };
  }

  if (session?.active) {
    const inactiveMs = Math.max(0, now - session.lastActivityAt);
    const isLongInactive = inactiveMs >= input.longInactiveMs;
    return {
      state: isLongInactive ? 'inactive-warning' : 'waiting-next-step',
      ...(session.sessionId ? { sessionId: session.sessionId } : {}),
      writeOwner: 'none',
      callerLabel: session.label,
      ...(session.lastAction ? { currentOrLastAction: session.lastAction } : {}),
      startedAt: session.startedAt,
      lastActivityAt: session.lastActivityAt,
      inactiveMs,
      isLongInactive,
      ...endedPart,
      canAgentRecover: 'auto',
    };
  }

  return {
    state: 'idle',
    writeOwner: 'none',
    ...endedPart,
    canAgentRecover: 'auto',
  };
}

export interface LeaseApprovalQueueDeps {
  now: () => number;
  longInactiveMs: () => number;
  recordEvent: (type: string, message: string, actor: 'system' | 'agent' | 'human', envId?: string) => void;
  onChange: () => void;
  onApprovedCleanup: (id: string) => void;
}

/** 封装审批等待/批准队列与非活跃提醒去重状态。 */
export class LeaseApprovalQueue {
  #deps: LeaseApprovalQueueDeps;
  #pendingApprovals = new Map<string, PendingApprovalEntry>();
  /** 记录已推送过 `inactive-warning` 态的 `sessionId`，避免重复触发无意义广播。 */
  #reportedInactiveSessions = new Set<string>();

  constructor(deps: LeaseApprovalQueueDeps) {
    this.#deps = deps;
  }

  pendingOf(id: string): PendingApprovalEntry | undefined {
    return this.#pendingApprovals.get(id);
  }

  clearInactiveReported(sessionId: string | undefined): void {
    if (sessionId) this.#reportedInactiveSessions.delete(sessionId);
  }

  isInactiveReported(sessionId: string): boolean {
    return this.#reportedInactiveSessions.has(sessionId);
  }

  /** 设置或清除等待人工审批状态（清除时取消旧的定时器与等待句柄，避免悬垂）。 */
  setAwaiting(id: string, info: { label?: string; action?: string } | null): void {
    if (!info) {
      if (this.clearPending(id, 'APPROVAL_REJECTED', `环境 ${id} 的审批请求已取消`)) {
        this.#deps.onChange();
      }
      return;
    }
    this.clearPending(id, 'APPROVAL_REJECTED', `环境 ${id} 的旧审批请求已被新请求取代`);
    this.#pendingApprovals.set(id, {
      label: info.label ? redactShieldText(info.label, 56) : undefined,
      action: info.action ? redactShieldText(info.action, 56) : undefined,
      startedAt: this.#deps.now(),
    });
    this.#deps.onChange();
  }

  /** 挂起等待人工批准控制权；批准则 resolve，拒绝/接管/结束或超时则以对应错误码 reject。 */
  waitForApproval(id: string, info: { label?: string; action?: string } = {}, timeoutMs = 60_000): Promise<void> {
    this.clearPending(id, 'APPROVAL_REJECTED', `环境 ${id} 的旧审批请求已被新请求取代`);
    return new Promise<void>((resolve, reject) => {
      const entry: PendingApprovalEntry = {
        label: info.label ? redactShieldText(info.label, 56) : undefined,
        action: info.action ? redactShieldText(info.action, 56) : undefined,
        startedAt: this.#deps.now(),
        resolve,
        reject,
      };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        entry.timer = setTimeout(
          () => {
            if (this.#pendingApprovals.get(id) !== entry) return;
            this.#pendingApprovals.delete(id);
            this.#deps.recordEvent('control.approvalTimeout', `control approval timed out for ${id}`, 'system', id);
            entry.reject?.(
              Object.assign(new Error(`等待人工批准环境 ${id} 控制权超时`), {
                code: 'APPROVAL_TIMEOUT',
              }),
            );
            this.#deps.onChange();
          },
          Math.min(Math.floor(timeoutMs), MAX_TIMEOUT_MS),
        );
        entry.timer.unref?.();
      }
      this.#pendingApprovals.set(id, entry);
      this.#deps.onChange();
    });
  }

  approve(id: string): { approved: boolean } {
    const pending = this.#pendingApprovals.get(id);
    if (!pending) return { approved: false };
    this.#pendingApprovals.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    this.#deps.onApprovedCleanup(id);
    this.#deps.recordEvent('control.approved', `human approved control for ${id}`, 'human', id);
    pending.resolve?.();
    this.#deps.onChange();
    return { approved: true };
  }

  reject(id: string): { rejected: boolean } {
    const pending = this.#pendingApprovals.get(id);
    if (!pending) return { rejected: false };
    this.#pendingApprovals.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    this.#deps.recordEvent('control.rejected', `human rejected control for ${id}`, 'human', id);
    pending.reject?.(
      Object.assign(new Error(`人工拒绝了环境 ${id} 的控制权申请`), {
        code: 'APPROVAL_REJECTED',
      }),
    );
    this.#deps.onChange();
    return { rejected: true };
  }

  clearPending(id: string, rejectCode?: 'APPROVAL_REJECTED', message?: string): boolean {
    const pending = this.#pendingApprovals.get(id);
    if (!pending) return false;
    this.#pendingApprovals.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (rejectCode && pending.reject) {
      pending.reject(Object.assign(new Error(message ?? `环境 ${id} 的审批请求已取消`), { code: rejectCode }));
    }
    return true;
  }

  /** 检查跨过长时间无活动阈值的托管会话（绝不强拆会话），返回是否有状态变更。 */
  checkInactiveTransitions(
    sessions: Iterable<readonly [string, AgentSessionState]>,
    hasLiveAgentLease: (id: string, now: number) => boolean,
  ): boolean {
    const now = this.#deps.now();
    const threshold = this.#deps.longInactiveMs();
    let changed = false;
    for (const [id, session] of sessions) {
      if (!session.active || !session.sessionId) continue;
      if (hasLiveAgentLease(id, now)) continue;
      if (now - session.lastActivityAt >= threshold && !this.#reportedInactiveSessions.has(session.sessionId)) {
        this.#reportedInactiveSessions.add(session.sessionId);
        changed = true;
      }
    }
    return changed;
  }

  /** 计算下一次定时器触发时刻（最早租约过期或 5min 失活提醒截止点）。 */
  findEarliestWatchDeadline(
    leases: Iterable<{ expiresAt: number }>,
    sessions: Iterable<readonly [string, AgentSessionState]>,
    hasLiveAgentLease: (id: string, now: number) => boolean,
  ): number | undefined {
    const now = this.#deps.now();
    const threshold = this.#deps.longInactiveMs();
    let earliest: number | undefined;
    const consider = (deadline: number) => {
      if (!Number.isFinite(deadline)) return;
      if (earliest === undefined || deadline < earliest) earliest = deadline;
    };
    for (const lease of leases) {
      if (lease.expiresAt > now) consider(lease.expiresAt);
    }
    for (const [id, session] of sessions) {
      if (!session.active || !session.sessionId || this.#reportedInactiveSessions.has(session.sessionId)) continue;
      if (hasLiveAgentLease(id, now)) continue;
      const inactiveAt = session.lastActivityAt + threshold;
      if (inactiveAt > now) consider(inactiveAt);
    }
    return earliest;
  }

  dispose(): void {
    for (const id of [...this.#pendingApprovals.keys()]) {
      this.clearPending(id, 'APPROVAL_REJECTED', `应用正在退出，环境 ${id} 的审批请求已取消`);
    }
  }
}

export function buildControlEndedSummary(
  reason: ControlEndedSummary['reason'],
  at: number,
  label?: string,
  lastAction?: string,
): ControlEndedSummary {
  return {
    reason,
    ...(label ? { label } : {}),
    ...(lastAction ? { lastAction } : {}),
    at,
  };
}

export function isSessionSupersededForRelease(
  isHumanTakeover: boolean,
  liveHumanLease: boolean,
  session: AgentSessionState | undefined,
  expectedSessionId: string,
): boolean {
  return isHumanTakeover || liveHumanLease || !session?.active || session.sessionId !== expectedSessionId;
}

export function assertAgentTabOperable(
  tabs:
    | {
        showing: boolean;
        viewVisible: boolean;
        attachedBelow?: boolean;
        activeId?: string;
        resolveRef: (ref: never) => string | undefined;
        attachBelow: () => boolean;
      }
    | undefined,
  id: string,
  usesBackgroundHost: boolean,
  getSelectedTabs: () => { viewVisible: boolean } | undefined,
  restoreDisplayedFocus: (selected: unknown) => void,
  recordAttach: (message: string) => void,
): boolean {
  if (!tabs) throw Object.assign(new Error(`environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
  if (tabs.showing) {
    if (!usesBackgroundHost || tabs.viewVisible) return false;
    if (!tabs.attachBelow()) return false;
    recordAttach(`${id} 临时借挂到隐藏宿主窗以绕过界面让开`);
    return true;
  }
  if (usesBackgroundHost) {
    if (!tabs.attachBelow()) return false;
    recordAttach(`${id} 临时挂到隐藏宿主窗以便接收输入`);
    return true;
  }
  const selected = getSelectedTabs();
  if (selected && !selected.viewVisible) {
    throw Object.assign(new Error(`界面上有浮层挡着页面区域，这时不能把后台环境挂上来操作；先关掉浮层`), {
      code: 'ENV_NOT_VISIBLE',
    });
  }
  if (!tabs.attachBelow()) return false;
  restoreDisplayedFocus(selected);
  recordAttach(`${id} 临时挂到最底层以便接收输入`);
  return true;
}

export function assertActiveTabRef(
  tabs: { activeId?: string; resolveRef: (ref: TabRef) => string | undefined } | undefined,
  id: string,
  ref?: TabRef,
): void {
  if (ref === undefined) return;
  if (!tabs) throw Object.assign(new Error(`environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
  const resolved = tabs.resolveRef(ref);
  if (!resolved || resolved !== tabs.activeId) {
    throw Object.assign(new Error(`tab ${String(ref)} 不是当前激活标签，输入会落到激活标签上；先 tab.select 再操作`), {
      code: 'TAB_NOT_VISIBLE',
    });
  }
}

export function assertTabInputOnScreen(
  tabs: { showing: boolean; attachedBelow?: boolean; viewVisible: boolean } | undefined,
  id: string,
): void {
  if (!tabs) throw Object.assign(new Error(`environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
  if (!tabs.showing || tabs.attachedBelow) return;
  if (!tabs.viewVisible) {
    throw Object.assign(
      new Error(
        `environment ${id} 的页面视图此刻被界面让开（浮层或插件页挡着），输入会被丢弃；先关掉浮层 / 切回环境页再操作`,
      ),
      { code: 'ENV_NOT_VISIBLE' },
    );
  }
}

interface BackgroundViewportController {
  evaluate: (script: string) => Promise<unknown>;
  emulateViewport: (width: number, height: number) => Promise<void>;
  clearEmulatedViewport: () => Promise<void>;
}

export async function prepareBackgroundViewport(
  controller: BackgroundViewportController | undefined,
  getViewportSize: () => { width: number; height: number },
): Promise<boolean> {
  if (!controller) return false;
  const size = (await controller.evaluate('({ width: innerWidth, height: innerHeight })').catch((err) => {
    ignoreExpectedCleanupError(err, 'already-destroyed', { context: 'lease.prepareBackgroundInput.eval' });
    return null;
  })) as { width?: number; height?: number } | null;
  if ((size?.width ?? 0) > 0 && (size?.height ?? 0) > 0) return false;
  const viewport = getViewportSize();
  await controller.emulateViewport(Math.max(1, viewport.width), Math.max(1, viewport.height)).catch((err) => {
    ignoreExpectedCleanupError(err, 'already-destroyed', { context: 'lease.prepareBackgroundInput.emulate' });
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  return true;
}

export async function clearBackgroundViewport(controller: BackgroundViewportController | undefined): Promise<void> {
  await controller?.clearEmulatedViewport().catch((err) => {
    ignoreExpectedCleanupError(err, 'already-destroyed', { context: 'lease.clearBackgroundInput' });
  });
}

export interface FallbackLeaseEnv {
  id: string;
  name: string;
  storagePath: string;
  createdBy: 'human';
  status: 'stopped';
  headed: boolean;
  order: number;
  createdAt: string;
  updatedAt: string;
  owner: 'none';
  activeSpaceId: SpaceId;
  spaces: [];
}

export function makeFallbackLeaseEnv(id: string): FallbackLeaseEnv {
  return {
    id,
    name: id,
    storagePath: '',
    createdBy: 'human',
    status: 'stopped',
    headed: true,
    order: 0,
    createdAt: '',
    updatedAt: '',
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [],
  };
}

export function resolveAcquirePrecheck(
  id: string,
  env: Environment,
  owner: 'agent' | 'human',
  label: string | undefined,
  current: LeaseHandle | undefined,
  now: number,
  ttl: number,
  existingLeaseId: string | undefined,
  hooks: {
    controlMode: (id: string) => 'ask' | 'auto';
    hasHumanTakeover: (id: string) => boolean;
    clearHumanTakeover: (id: string) => void;
    recordAutoTakeover: (fromOwner: ControlOwner) => void;
    afterRenew: (lease: LeaseHandle) => void;
  },
): LeaseHandle | undefined {
  if (current && current.expiresAt > now) {
    if (current.owner === owner) {
      if (owner === 'agent' && existingLeaseId !== current.leaseId) {
        throw buildActiveLeaseBusyError(id, current, now, 'acquire');
      }
      current.expiresAt = renewLease(env, current.leaseId, ttl, now).leaseExpiresAt ?? now + ttl;
      if (label) current.label = label;
      hooks.afterRenew(current);
      return current;
    }
    if (owner !== 'agent' || hooks.controlMode(id) !== 'auto') {
      throw buildActiveLeaseBusyError(id, current, now, 'acquire');
    }
    hooks.recordAutoTakeover(current.owner);
    return undefined;
  }
  if (owner === 'agent' && hooks.hasHumanTakeover(id)) {
    // 跨 60s 租约 TTL 持久锁定：ask 策略下绝不允许 Agent 在人工接管 60s 后静默抢回控制权
    if (hooks.controlMode(id) !== 'auto') {
      const persistentLease: LeaseHandle = {
        environmentId: id,
        space: 'agent',
        owner: 'human',
        label: current?.label ?? 'human',
        leaseId: current?.leaseId ?? '',
        expiresAt: current?.expiresAt ?? now,
      };
      throw buildActiveLeaseBusyError(id, persistentLease, now, 'acquire', { persistentTakeover: true });
    }
    hooks.recordAutoTakeover('human');
    hooks.clearHumanTakeover(id);
  }
  return undefined;
}

export function applySessionOnAcquire(
  id: string,
  lease: { sessionId?: string },
  owner: 'agent' | 'human',
  label: string | undefined,
  now: number,
  state: {
    sessions: Map<string, AgentSessionState>;
    humanTakeovers: Set<string>;
    approvals: LeaseApprovalQueue;
    clearSteps: (id: string) => void;
  },
): void {
  if (owner !== 'agent') {
    const prevSession = state.sessions.get(id);
    state.approvals.clearInactiveReported(prevSession?.sessionId);
    state.sessions.delete(id);
    state.clearSteps(id);
    return;
  }
  state.humanTakeovers.delete(id);
  state.approvals.clearPending(id);
  const existingSession = state.sessions.get(id);
  const safeLabel = label ? redactShieldText(label, 56) : undefined;
  if (existingSession?.active) {
    if (!existingSession.sessionId) existingSession.sessionId = crypto.randomUUID();
    state.approvals.clearInactiveReported(existingSession.sessionId);
    existingSession.phase = 'acting';
    existingSession.lastActivityAt = now;
    existingSession.actionCount += 1;
    if (safeLabel) existingSession.label = safeLabel;
    lease.sessionId = existingSession.sessionId;
    return;
  }
  const sessionId = crypto.randomUUID();
  state.clearSteps(id);
  state.sessions.set(id, {
    sessionId,
    active: true,
    phase: 'acting',
    label: safeLabel || 'Agent',
    startedAt: now,
    lastActivityAt: now,
    actionCount: 1,
  });
  lease.sessionId = sessionId;
}

export function applySessionOnRelease(
  id: string,
  leaseOwner: ControlOwner,
  leaseLabel: string | undefined,
  session: AgentSessionState | undefined,
  actor: 'agent' | 'human',
  keepSession: boolean,
  now: number,
  state: {
    sessions: Map<string, AgentSessionState>;
    lastEndedSummaries: Map<string, ControlEndedSummary>;
    approvals: LeaseApprovalQueue;
    clearSteps: (id: string) => void;
  },
): void {
  if (keepSession && session?.active) {
    session.phase = 'thinking';
    session.lastActivityAt = now;
    state.approvals.clearInactiveReported(session.sessionId);
    return;
  }
  state.approvals.clearInactiveReported(session?.sessionId);
  state.sessions.delete(id);
  state.clearSteps(id);
  if (session || leaseOwner === 'agent') {
    state.lastEndedSummaries.set(
      id,
      buildControlEndedSummary(
        actor === 'human' ? 'human-ended' : 'finished',
        now,
        session?.label ?? leaseLabel,
        session?.lastAction,
      ),
    );
  }
}

export function applyFinishAgentSession(
  id: string,
  actor: 'agent' | 'human',
  options: { sessionId?: string; leaseId?: string },
  now: number,
  state: {
    leases: Map<string, LeaseHandle>;
    sessions: Map<string, AgentSessionState>;
    humanTakeovers: Set<string>;
    lastEndedSummaries: Map<string, ControlEndedSummary>;
    approvals: LeaseApprovalQueue;
    clearSteps: (id: string) => void;
    emitLeaseCleared: (space: SpaceId) => void;
  },
): { finished: boolean; ignoredReason?: 'session-superseded' | 'active-lease-conflict' } {
  const session = state.sessions.get(id);
  const current = state.leases.get(id);
  const liveAgentLease =
    current && current.space === 'agent' && current.owner === 'agent' && current.expiresAt > now ? current : undefined;
  const liveHumanLease =
    current && current.space === 'agent' && current.owner === 'human' && current.expiresAt > now ? current : undefined;

  if (options.sessionId !== undefined) {
    if (
      isSessionSupersededForRelease(state.humanTakeovers.has(id), Boolean(liveHumanLease), session, options.sessionId)
    ) {
      return { finished: false, ignoredReason: 'session-superseded' };
    }
  } else if (actor === 'agent' && liveAgentLease && options.leaseId !== liveAgentLease.leaseId) {
    return { finished: false, ignoredReason: 'active-lease-conflict' };
  }

  const hadSession = state.sessions.delete(id);
  state.approvals.clearInactiveReported(session?.sessionId);
  state.clearSteps(id);
  const clearedPendingApproval = state.approvals.clearPending(
    id,
    'APPROVAL_REJECTED',
    '托管会话已结束，审批请求已取消',
  );
  const clearedHumanTakeover = actor === 'human' ? state.humanTakeovers.delete(id) : false;
  let releasedAgentLease = false;
  if (current && current.space === 'agent' && current.owner === 'agent') {
    state.leases.delete(id);
    releasedAgentLease = true;
    state.emitLeaseCleared(current.space);
  }
  if (!hadSession && !releasedAgentLease && !clearedHumanTakeover && !clearedPendingApproval) {
    return { finished: false };
  }
  if (hadSession || releasedAgentLease) {
    state.lastEndedSummaries.set(
      id,
      buildControlEndedSummary(
        actor === 'human' ? 'human-ended' : 'finished',
        now,
        session?.label ?? current?.label,
        session?.lastAction,
      ),
    );
  }
  return { finished: true };
}
