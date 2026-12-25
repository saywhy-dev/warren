import { controlModeFor } from '../domain/approval.ts';
import { DEFAULT_APP_SETTINGS } from '../domain/settings-defaults.ts';
import { resolveEffectiveSettings, type StartupEnvSnapshot } from '../domain/effective-settings.ts';
import { acquireLease, diagnoseLease, releaseLease, renewLease, type LeaseDenial } from '../domain/environment.ts';
import type {
  InputShield,
  ShieldDockAnchor,
  ShieldMode,
  ShieldPhase,
  ShieldSessionSnapshot,
  ShieldStepItem,
  ShieldStepTone,
  ShieldTheme,
  ShieldVisualAction,
} from '../input-shield.ts';
import { normalizeDockAnchor, normalizeShieldSteps, redactShieldText } from '../ui/input-shield-view.ts';
import type { TabManager } from '../tabs.ts';
import type {
  AgentControlState,
  AgentSessionState,
  ControlEndedSummary,
  ControlOwner,
  ControlPolicy,
  ControlSummary,
  Environment,
  EnvironmentConfig,
  PluginBusEventType,
  SpaceId,
  TabRef,
  ViewportRect,
} from '../../shared/types.ts';

const DEFAULT_LEASE_TTL_MS = 60_000;
const MAX_LEASE_TTL_MS = 10 * 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Agent 托管会话处于等待下一步且无新动作的提醒阈值（仅标记提醒，绝不强拆会话）。 */
export const LONG_INACTIVE_MS = 5 * 60_000;

interface PendingApprovalEntry {
  label?: string;
  action?: string;
  startedAt: number;
  resolve?: () => void;
  reject?: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Lease TTL 单一解析入口（委托 `resolveEffectiveSettings`，禁止散读 `process.env`）。
 */
export function leaseTtlMs(startupEnv?: StartupEnvSnapshot): number {
  if (!startupEnv) return DEFAULT_LEASE_TTL_MS;
  return resolveEffectiveSettings(DEFAULT_APP_SETTINGS, startupEnv).effectiveLeaseTtlMs;
}

export interface LeaseHandle {
  environmentId: string;
  space: SpaceId;
  owner: ControlOwner;
  label?: string;
  leaseId: string;
  expiresAt: number;
  /** 仅 `owner === 'agent'` 时附带所属托管会话代际 ID。 */
  sessionId?: string;
}

export interface FinishSessionResult {
  finished: boolean;
  ignoredReason?: 'session-superseded' | 'active-lease-conflict';
}

export interface ReleaseLeaseResult {
  released: boolean;
  ignoredReason?: 'session-superseded';
}

export type TabManagerLike = Pick<
  TabManager,
  'showing' | 'viewVisible' | 'activeId' | 'attachBelow' | 'detachBelow' | 'resolveRef' | 'controller' | 'active'
> & {
  attachedBelow?: boolean;
  peekActive?: TabManager['peekActive'];
  peekController?: TabManager['peekController'];
  controllerFor?: TabManager['controllerFor'];
};

export type ShieldLike = Pick<InputShield, 'attached' | 'setCallerLabel' | 'setVisible' | 'setBounds' | 'destroy'> & {
  setShowControlPill?: (show: boolean) => void;
  setMode?: (mode: ShieldMode) => void;
  setTheme?: (theme: ShieldTheme) => void;
  setDockAnchor?: (anchor: ShieldDockAnchor) => void;
  setSession?: (session: ShieldSessionSnapshot) => void;
  showAction?: (action: ShieldVisualAction) => void;
  osProcessId?: number;
};

export interface LeaseCoordinatorDeps {
  getEnvironment: (id: string) => Environment | undefined;
  getConfig: (id: string) => EnvironmentConfig | undefined;
  getControlPolicy: () => ControlPolicy;
  getSpaceManager: (id: string, space?: SpaceId) => TabManagerLike | undefined;
  getSelectedId: () => string | undefined;
  getActiveSpace: (id: string) => SpaceId;
  getViewVisible: () => boolean;
  getPageBounds: () => ViewportRect;
  /** 当环境处于双面同屏模式时返回 true，此时护盾固定覆盖右侧 Agent 槽位。 */
  isSpaceSplit?: (id: string) => boolean;
  /** 读取护盾目标矩形（双面同屏时返回右侧 Agent 槽矩形，单面态回退 `getPageBounds()`）。 */
  getShieldBounds?: (id: string) => ViewportRect;
  getViewportSize: () => { width: number; height: number };
  selectSpaceView: (id: string, space: SpaceId) => void;
  restoreDisplayedFocus: (selected: TabManagerLike | undefined) => void;
  touch: (id: string) => void;
  recordEvent: (type: string, message: string, actor: 'system' | 'agent' | 'human', envId?: string) => void;
  onChange: () => void;
  emitBusEvent: (type: PluginBusEventType, environmentId: string, payload: Record<string, unknown>) => void;
  createShield: (id: string, onTakeover: () => void, onFinish?: () => void, onOpenInspector?: () => void) => ShieldLike;
  onOpenInspector?: (id: string, tab: 'events') => void;
  attachAndRaiseShield: (shield: ShieldLike, bounds: ViewportRect) => void;
  detachShield: (shield: ShieldLike) => void;
  focusForInput?: (id: string, space: SpaceId) => Promise<void>;
  ensureRenderFocus?: (id: string, space: SpaceId) => Promise<void>;
  /** 是否启用了独立的永久隐藏宿主窗（`BackgroundHostWindow`）：启用后后台/被浮层让开的视图挂载到隐藏宿主窗，不再触发 `ENV_NOT_VISIBLE`。 */
  hasBackgroundHost?: () => boolean;
  onLeaseStateChanged?: (id: string, active: boolean) => void;
  /** 是否有真实在途动作/命令（区分 `acting` 与显式空锁 `locked-standby`）。 */
  hasInFlightCommand?: (id: string) => boolean;
  /** 自定义长时间无活动提醒阈值（默认 5 分钟，供受控时钟测试）。 */
  longInactiveMs?: number;
  leaseTtlMs?: () => number;
  now?: () => number;
}

/**
 * 控制权租约与输入就绪协作者：
 * 负责 `acquire` / `release` / `takeover` / `renew` / `assertWritable` /
 * `assertInputOnScreen` / `ensureOperable` / `detachOperable` /
 * `prepareBackgroundInput` / `clearBackgroundInput` 与 `InputShield` 同步。
 *
 * 对 Electron 只使用 `import type`，可在 `node --test` 中无 Electron 依赖地完整单测。
 */
export class LeaseCoordinator {
  #deps: LeaseCoordinatorDeps;
  #leases = new Map<string, LeaseHandle>();
  /** 上层 Agent 空间托管会话态（与底层瞬时写锁解耦，AI 首次写入进入，仅显式结束或人工干预退出）。 */
  #agentSessions = new Map<string, AgentSessionState>();
  /** 等待人工批准的请求元信息与可等待句柄（供 `controlSummary` 派生 `'awaiting-approval'` 并闭环批准/拒绝）。 */
  #pendingApprovals = new Map<string, PendingApprovalEntry>();
  /** 最近一次人工接管标记，直到人工释放/结束或新 Agent 按 auto 策略合法接管前保持 `'human-takeover'`。 */
  #humanTakeovers = new Set<string>();
  /** 最近一次托管结束摘要（供 UI 展示正常结束 / 人工结束 / 人工接管）。 */
  #lastEndedSummaries = new Map<string, ControlEndedSummary>();
  /** 记录已推送过 `inactive-warning` 态的 `sessionId`，避免重复触发无意义广播。 */
  #reportedInactiveSessions = new Set<string>();
  /** 每个环境当前 Agent 托管会话的最近 5 条操作步骤（脱敏后推送给原生灵动岛）。 */
  #recentSteps = new Map<string, ShieldStepItem[]>();
  /** 独立于环境休眠开关的轻量单一定时器：按最近租约到期或 5min 失活提醒截止点精确调度。 */
  #watchTimer?: ReturnType<typeof setTimeout>;
  #watchDeadline?: number;
  /** 全局单实例透明护盾，同一时刻仅挂载到当前可见的 Agent Space，消除多环境 N 份 WebGL 视图内存开销。 */
  #sharedShield?: ShieldLike;
  #shieldOwnerEnvId?: string;
  #shieldDetachedAt = 0;
  #ttlOverrideMs?: number;
  #showControlPill = true;
  #shieldTheme: ShieldTheme = 'dark';
  #shieldDockAnchor: ShieldDockAnchor = 'bottom-center';

  constructor(deps: LeaseCoordinatorDeps) {
    this.#deps = deps;
  }

  setLeaseTtlMs(ms?: number): void {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
      this.#ttlOverrideMs = Math.max(30_000, Math.min(Math.floor(ms), MAX_LEASE_TTL_MS));
      return;
    }
    this.#ttlOverrideMs = undefined;
  }

  setShowControlPill(show: boolean): void {
    this.#showControlPill = show;
    this.#sharedShield?.setShowControlPill?.(show);
  }

  setShieldTheme(theme: ShieldTheme): void {
    this.#shieldTheme = theme;
    this.#sharedShield?.setTheme?.(theme);
  }

  setShieldDockAnchor(anchor: ShieldDockAnchor): void {
    const next = normalizeDockAnchor(anchor);
    this.#shieldDockAnchor = next;
    this.#sharedShield?.setDockAnchor?.(next);
  }

  recentSteps(id: string): ShieldStepItem[] {
    return [...(this.#recentSteps.get(id) ?? [])];
  }

  rawLease(id: string): LeaseHandle | undefined {
    return this.#leases.get(id);
  }

  /** 纯只读读取未过期租约，不触发任何副作用（供状态装饰使用）。 */
  liveLease(id: string): LeaseHandle | undefined {
    const lease = this.#leases.get(id);
    if (!lease || lease.expiresAt <= this.#now()) return undefined;
    return lease;
  }

  /** 读取当前环境的 Agent 托管会话态（若处于托管态返回浅拷贝，否则 undefined）。 */
  agentSession(id: string): AgentSessionState | undefined {
    const session = this.#agentSessions.get(id);
    return session?.active ? { ...session } : undefined;
  }

  /** 纯只读查询环境是否仍处于人工接管锁定态（跨 60s 租约 TTL 持久保留）。 */
  isHumanTakeover(id: string): boolean {
    return this.#humanTakeovers.has(id);
  }

  /** 设置或清除等待人工审批状态（清除时取消旧的定时器与等待句柄，避免悬垂）。 */
  setAwaitingApproval(id: string, info: { label?: string; action?: string } | null): void {
    if (!info) {
      if (this.#clearPendingApproval(id, 'APPROVAL_REJECTED', `环境 ${id} 的审批请求已取消`)) {
        this.#deps.onChange();
      }
      return;
    }
    this.#clearPendingApproval(id, 'APPROVAL_REJECTED', `环境 ${id} 的旧审批请求已被新请求取代`);
    this.#pendingApprovals.set(id, {
      label: info.label ? redactShieldText(info.label, 56) : undefined,
      action: info.action ? redactShieldText(info.action, 56) : undefined,
      startedAt: this.#now(),
    });
    this.#deps.onChange();
  }

  /** 挂起等待人工批准控制权；批准则 resolve，拒绝/接管/结束或超时则以对应错误码 reject。 */
  waitForControlApproval(
    id: string,
    info: { label?: string; action?: string } = {},
    timeoutMs = 60_000,
  ): Promise<void> {
    this.#clearPendingApproval(id, 'APPROVAL_REJECTED', `环境 ${id} 的旧审批请求已被新请求取代`);
    return new Promise<void>((resolve, reject) => {
      const entry: PendingApprovalEntry = {
        label: info.label ? redactShieldText(info.label, 56) : undefined,
        action: info.action ? redactShieldText(info.action, 56) : undefined,
        startedAt: this.#now(),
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

  /** 人工批准等待中的 Agent 控制权请求，并同步解除残留人工接管与 human 租约。 */
  approveAgentControl(id: string): { approved: boolean } {
    const pending = this.#pendingApprovals.get(id);
    if (!pending) return { approved: false };
    this.#pendingApprovals.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    const clearedTakeover = this.#humanTakeovers.delete(id);
    const current = this.#leases.get(id);
    let clearedHumanLease = false;
    if (current && current.space === 'agent' && current.owner === 'human') {
      this.#leases.delete(id);
      clearedHumanLease = true;
      this.#deps.emitBusEvent('lease.changed', id, {
        owner: 'none',
        space: current.space,
      });
    }
    if (clearedTakeover || clearedHumanLease) {
      this.#deps.onLeaseStateChanged?.(id, false);
      this.syncShield(id);
      this.#scheduleWatch();
    }
    this.#deps.recordEvent('control.approved', `human approved control for ${id}`, 'human', id);
    pending.resolve?.();
    this.#deps.onChange();
    return { approved: true };
  }

  /** 人工拒绝等待中的 Agent 控制权请求。 */
  rejectAgentControl(id: string): { rejected: boolean } {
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

  /** 由独立定时器或 `onSweep` 调用：检查跨过长时间无活动阈值的托管会话并触发一次 UI 刷新（绝不强拆会话）。 */
  checkInactiveTransitions(): boolean {
    const now = this.#now();
    const threshold = this.#longInactiveMs();
    let changed = false;
    for (const [id, session] of this.#agentSessions) {
      if (!session.active || !session.sessionId) continue;
      const lease = this.#leases.get(id);
      const hasLiveAgentLease = Boolean(lease && lease.owner === 'agent' && lease.expiresAt > now);
      if (hasLiveAgentLease) continue;
      if (now - session.lastActivityAt >= threshold && !this.#reportedInactiveSessions.has(session.sessionId)) {
        this.#reportedInactiveSessions.add(session.sessionId);
        changed = true;
      }
    }
    if (changed) this.#deps.onChange();
    this.#scheduleWatch();
    return changed;
  }

  /**
   * 控制权与托管会话细分摘要（唯一单源派生，绝不伪造动作或强杀长任务）。
   */
  controlSummary(id: string): ControlSummary {
    const now = this.#now();
    const lease = this.liveLease(id);
    const session = this.#agentSessions.get(id);
    const lastEndedSummary = this.#lastEndedSummaries.get(id);
    const pendingApproval = this.#pendingApprovals.get(id);

    if (pendingApproval) {
      return {
        state: 'awaiting-approval',
        writeOwner: lease?.owner ?? 'none',
        ...(pendingApproval.label ? { callerLabel: pendingApproval.label } : {}),
        ...(pendingApproval.action ? { currentOrLastAction: pendingApproval.action } : {}),
        startedAt: pendingApproval.startedAt,
        ...(lastEndedSummary ? { lastEndedSummary: { ...lastEndedSummary } } : {}),
        canAgentRecover: 'needs-approval',
      };
    }

    if (lease?.owner === 'human' || this.#humanTakeovers.has(id)) {
      return {
        state: 'human-takeover',
        writeOwner: lease ? lease.owner : 'none',
        callerLabel: lease?.label ?? 'human',
        ...(lastEndedSummary ? { lastEndedSummary: { ...lastEndedSummary } } : {}),
        canAgentRecover: this.#controlMode(id) === 'auto' ? 'auto' : 'blocked-by-takeover',
      };
    }

    if (lease?.owner === 'agent') {
      const hasInFlight = Boolean(this.#deps.hasInFlightCommand?.(id));
      const state: AgentControlState = hasInFlight ? 'acting' : 'locked-standby';
      const inactiveMs = session ? Math.max(0, now - session.lastActivityAt) : 0;
      const callerLabel = lease.label ?? session?.label;
      return {
        state,
        ...((session?.sessionId ?? lease.sessionId) ? { sessionId: session?.sessionId ?? lease.sessionId } : {}),
        writeOwner: 'agent',
        ...(callerLabel ? { callerLabel } : {}),
        ...(session?.lastAction ? { currentOrLastAction: session.lastAction } : {}),
        ...(session?.startedAt !== undefined ? { startedAt: session.startedAt } : {}),
        ...(session?.lastActivityAt !== undefined ? { lastActivityAt: session.lastActivityAt } : {}),
        inactiveMs,
        isLongInactive: false,
        ...(lastEndedSummary ? { lastEndedSummary: { ...lastEndedSummary } } : {}),
        canAgentRecover: 'auto',
      };
    }

    if (session?.active) {
      const inactiveMs = Math.max(0, now - session.lastActivityAt);
      const isLongInactive = inactiveMs >= this.#longInactiveMs();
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
        ...(lastEndedSummary ? { lastEndedSummary: { ...lastEndedSummary } } : {}),
        canAgentRecover: 'auto',
      };
    }

    return {
      state: 'idle',
      writeOwner: 'none',
      ...(lastEndedSummary ? { lastEndedSummary: { ...lastEndedSummary } } : {}),
      canAgentRecover: 'auto',
    };
  }

  /** Agent 是否正处于托管操作态（持有效写锁 或 上层托管会话活跃）。 */
  isAgentOperating(id: string): boolean {
    return this.isAgentControlling(id) || Boolean(this.#agentSessions.get(id)?.active);
  }

  /** 记录 Agent 托管会话内的动作/状态步骤（脱敏并保留最近 5 条），仅在活跃托管会话内写入，同步推送至灵动岛。 */
  recordAgentActivity(id: string, label: string, options: { detail?: string; tone?: ShieldStepTone } = {}): void {
    const session = this.#agentSessions.get(id);
    if (!session?.active) return;
    const safeLabel = redactShieldText(label, 56);
    if (!safeLabel) return;
    const now = this.#now();
    session.lastActivityAt = now;
    session.lastAction = safeLabel;
    if (session.sessionId) this.#reportedInactiveSessions.delete(session.sessionId);
    this.#appendStep(id, safeLabel, options.tone ?? 'info', options.detail, now);
    this.#scheduleWatch();
    this.#pushSession(id);
  }

  /** 刷新已激活的 Agent 托管会话活跃时间（只读观测如 snapshot/read 时保活，不创建新会话）。 */
  touchAgentSession(id: string, actionText?: string): void {
    const session = this.#agentSessions.get(id);
    if (!session?.active) return;
    const now = this.#now();
    session.lastActivityAt = now;
    if (session.sessionId) this.#reportedInactiveSessions.delete(session.sessionId);
    if (actionText) {
      const safeAction = redactShieldText(actionText, 56);
      if (safeAction) {
        session.lastAction = safeAction;
        this.#appendStep(id, safeAction, 'info', undefined, now);
      }
    }
    this.#scheduleWatch();
    this.#pushSession(id);
  }

  /**
   * 显式结束 Agent 空间托管会话态（AI 调 `env.finish` 或人点「结束」），同时清理残留 Agent 写锁并撤除蒙层。
   * - 携带 `options.sessionId` 时严格校验会话代际：无会话、已被人工接管或已是新会话则安全忽略（绝不误杀新会话）；
   * - `actor === 'agent'` 且未传 `sessionId` 时，若存在活跃 Agent 写锁且未传匹配 `leaseId`，拒绝盲目强关。
   */
  finishAgentSession(
    id: string,
    actor: 'agent' | 'human' = 'agent',
    options: { sessionId?: string; leaseId?: string } = {},
  ): FinishSessionResult {
    const now = this.#now();
    const session = this.#agentSessions.get(id);
    const current = this.#leases.get(id);
    const liveAgentLease =
      current && current.space === 'agent' && current.owner === 'agent' && current.expiresAt > now
        ? current
        : undefined;
    const liveHumanLease =
      current && current.space === 'agent' && current.owner === 'human' && current.expiresAt > now
        ? current
        : undefined;

    if (options.sessionId !== undefined) {
      if (
        this.#humanTakeovers.has(id) ||
        liveHumanLease ||
        !session?.active ||
        session.sessionId !== options.sessionId
      ) {
        return { finished: false, ignoredReason: 'session-superseded' };
      }
    } else if (actor === 'agent' && liveAgentLease && options.leaseId !== liveAgentLease.leaseId) {
      return { finished: false, ignoredReason: 'active-lease-conflict' };
    }

    const hadSession = this.#agentSessions.delete(id);
    if (session?.sessionId) this.#reportedInactiveSessions.delete(session.sessionId);
    this.#recentSteps.delete(id);
    const clearedPendingApproval = this.#clearPendingApproval(
      id,
      'APPROVAL_REJECTED',
      '托管会话已结束，审批请求已取消',
    );
    const clearedHumanTakeover = actor === 'human' ? this.#humanTakeovers.delete(id) : false;
    let releasedAgentLease = false;
    if (current && current.space === 'agent' && current.owner === 'agent') {
      this.#leases.delete(id);
      releasedAgentLease = true;
      this.#deps.emitBusEvent('lease.changed', id, {
        owner: 'none',
        space: current.space,
      });
    }
    if (!hadSession && !releasedAgentLease && !clearedHumanTakeover && !clearedPendingApproval) {
      return { finished: false };
    }
    if (hadSession || releasedAgentLease) {
      this.#lastEndedSummaries.set(id, {
        reason: actor === 'human' ? 'human-ended' : 'finished',
        ...((session?.label ?? current?.label) ? { label: session?.label ?? current?.label } : {}),
        ...(session?.lastAction ? { lastAction: session.lastAction } : {}),
        at: now,
      });
    }
    this.#deps.onLeaseStateChanged?.(id, false);
    this.#deps.recordEvent('agent.session.finished', `${actor} 结束了 ${id} 的 Agent 托管操作`, actor, id);
    this.syncShield(id);
    this.#scheduleWatch();
    this.#deps.onChange();
    return { finished: true };
  }

  /** 显式清理所有已过期租约并同步护盾/降频状态（由独立定时器、定时清扫或写路径调用，不放在读路径里）。 */
  pruneExpiredLeases(): number {
    const now = this.#now();
    let pruned = 0;
    for (const [id, lease] of this.#leases) {
      if (lease.expiresAt <= now) {
        this.#leases.delete(id);
        const session = this.#agentSessions.get(id);
        if (lease.owner === 'agent' && session?.active) {
          // 底层写锁自然到期时不强撤上层托管会话，平滑切入 thinking 避免长思考间隙闪烁消失
          session.phase = 'thinking';
        }
        this.#deps.onLeaseStateChanged?.(id, Boolean(session?.active));
        this.syncShield(id);
        pruned += 1;
      }
    }
    this.#scheduleWatch();
    return pruned;
  }

  /** 读取未过期租约；若已过期顺带清理并返回 undefined。 */
  pruneAndGetLiveLease(id: string): LeaseHandle | undefined {
    const lease = this.#leases.get(id);
    if (!lease) return undefined;
    if (lease.expiresAt <= this.#now()) {
      this.#leases.delete(id);
      const session = this.#agentSessions.get(id);
      if (lease.owner === 'agent' && session?.active) {
        session.phase = 'thinking';
      }
      this.#deps.onLeaseStateChanged?.(id, Boolean(session?.active));
      this.syncShield(id);
      return undefined;
    }
    return lease;
  }

  hasLiveLease(id: string): boolean {
    const lease = this.#leases.get(id);
    return Boolean((lease && lease.expiresAt > this.#now()) || this.#agentSessions.get(id)?.active);
  }

  hasActiveAgentLease(): boolean {
    const now = this.#now();
    if ([...this.#agentSessions.values()].some((session) => session.active)) return true;
    return [...this.#leases.values()].some(
      (lease) => lease.space === 'agent' && lease.owner === 'agent' && lease.expiresAt > now,
    );
  }

  spaceOwner(id: string, space: SpaceId): ControlOwner {
    if (space === 'person') return 'human';
    const lease = this.#leases.get(id);
    if (lease && lease.expiresAt > this.#now() && lease.space === 'agent') return lease.owner;
    return this.#humanTakeovers.has(id) ? 'human' : 'none';
  }

  /** 读取当前环境生效的控制权策略（环境级 > 全局）。 */
  controlMode(id: string): 'ask' | 'auto' {
    return this.#controlMode(id);
  }

  /**
   * 人机协作 2.0：我的空间永远可写；Agent Space 在 Agent 持权或托管会话活跃期间锁定防误点，
   * 空闲态（无锁且无托管会话）与人工接管态（owner === 'human'）允许人工直接交互和导航。
   */
  canHumanNavigate(id: string, space: SpaceId): boolean {
    if (space === 'person') return true;
    return !this.isAgentOperating(id);
  }

  isAgentControlling(id: string): boolean {
    const lease = this.#leases.get(id);
    return Boolean(lease && lease.space === 'agent' && lease.owner === 'agent' && lease.expiresAt > this.#now());
  }

  assertHumanAgentWritable(id: string): void {
    const now = this.#now();
    const lease = this.#leases.get(id);
    if (lease && lease.expiresAt > now && lease.space === 'agent' && lease.owner === 'agent') {
      throw this.#activeLeaseBusyError(id, lease, now, 'assertHumanAgentWritable');
    }
    const session = this.#agentSessions.get(id);
    if (session?.active) {
      const holderLabel = session.label || 'agent';
      throw Object.assign(new Error(`Agent Space ${id} 正处于活跃托管会话（标签：${holderLabel}）`), {
        code: 'ENV_BUSY',
        details: {
          hint: `当前环境仍有活跃的 Agent 托管会话（标签：${holderLabel}）。如确认要结束托管，请调用 warren env finish ${id} 或在桌面端点击结束/接管，切勿盲目抢锁。`,
          remedy: `warren env list`,
          data: { holderOwner: 'agent', holderLabel, sessionActive: true, context: 'assertHumanAgentWritable' },
        },
      });
    }
  }

  shieldAttached(id: string): boolean {
    return Boolean(this.#sharedShield?.attached && this.#shieldOwnerEnvId === id);
  }

  repositionShield(id: string, bounds: ViewportRect): void {
    if (this.#sharedShield?.attached && this.#shieldOwnerEnvId === id) {
      this.#sharedShield.setBounds(bounds);
    }
  }

  setShieldVisible(id: string, visible: boolean): void {
    if (this.#shieldOwnerEnvId === id) {
      this.#sharedShield?.setVisible(visible);
    }
  }

  detachShieldOnly(id: string): void {
    if (this.#sharedShield && this.#shieldOwnerEnvId === id) {
      this.#deps.detachShield(this.#sharedShield);
      this.#shieldOwnerEnvId = undefined;
      this.#shieldDetachedAt = this.#now();
    }
  }

  clearEnv(id: string): void {
    const prevSession = this.#agentSessions.get(id);
    if (prevSession?.sessionId) this.#reportedInactiveSessions.delete(prevSession.sessionId);
    this.#leases.delete(id);
    this.#agentSessions.delete(id);
    this.#clearPendingApproval(id, 'APPROVAL_REJECTED', `环境 ${id} 已清理，审批请求已取消`);
    this.#humanTakeovers.delete(id);
    this.#lastEndedSummaries.delete(id);
    this.#recentSteps.delete(id);
    this.#deps.onLeaseStateChanged?.(id, false);
    if (this.#sharedShield && this.#shieldOwnerEnvId === id) {
      this.#deps.detachShield(this.#sharedShield);
      this.#shieldOwnerEnvId = undefined;
      this.#shieldDetachedAt = this.#now();
    }
    this.#scheduleWatch();
  }

  /** 销毁协作者：清理独立定时器、全部挂起审批句柄以及共享输入护盾视图。 */
  dispose(): void {
    if (this.#watchTimer) {
      clearTimeout(this.#watchTimer);
      this.#watchTimer = undefined;
      this.#watchDeadline = undefined;
    }
    for (const id of [...this.#pendingApprovals.keys()]) {
      this.#clearPendingApproval(id, 'APPROVAL_REJECTED', `应用正在退出，环境 ${id} 的审批请求已取消`);
    }
    this.destroyShield();
  }

  /** 回收长时间脱离屏幕的闲置输入护盾视图（`idleMs = 0` 立即回收未挂载护盾）。 */
  reclaimIdleShield(idleMs = 0): number {
    if (!this.#sharedShield || this.#shieldOwnerEnvId || this.#sharedShield.attached) return 0;
    if (idleMs > 0 && (this.#shieldDetachedAt <= 0 || this.#now() - this.#shieldDetachedAt < idleMs)) return 0;
    this.destroyShield();
    return 1;
  }

  /** 应用退出前彻底销毁全局共享输入护盾视图。 */
  destroyShield(): void {
    if (!this.#sharedShield) return;
    this.#deps.detachShield(this.#sharedShield);
    this.#sharedShield.destroy();
    this.#sharedShield = undefined;
    this.#shieldOwnerEnvId = undefined;
    this.#shieldDetachedAt = 0;
  }

  /** 返回当前共享护盾进程的归因信息（未创建或已销毁时返回空数组）。 */
  shieldProcessInfos(): Array<{ pid: number; label: string }> {
    const pid = this.#sharedShield?.osProcessId;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      return [{ pid, label: 'Agent 输入护盾' }];
    }
    return [];
  }

  /**
   * 护盾只跟当前选中且处于 Agent 托管运行态的 Agent Space 走：
   * 空闲态与人工接管态绝不挂载遮罩，零误拦、零多余进程。
   */
  syncShield(id: string, options: { createIfMissing?: boolean } = {}): void {
    const createIfMissing = options.createIfMissing ?? true;
    const lease = this.#leases.get(id);
    const agentControlling = Boolean(
      lease && lease.space === 'agent' && lease.owner === 'agent' && lease.expiresAt > this.#now(),
    );
    const session = this.#agentSessions.get(id);
    const agentOperating = agentControlling || Boolean(session?.active);
    const split = Boolean(this.#deps.isSpaceSplit?.(id));
    const active =
      this.#deps.getSelectedId() === id && (split || this.#deps.getActiveSpace(id) === 'agent') && agentOperating;
    if (!active) {
      if (this.#sharedShield && this.#shieldOwnerEnvId === id) {
        this.#sharedShield.setMode?.('idle');
        this.#deps.detachShield(this.#sharedShield);
        this.#shieldOwnerEnvId = undefined;
        this.#shieldDetachedAt = this.#now();
      }
      return;
    }
    if (!this.#sharedShield && createIfMissing) {
      this.#sharedShield = this.#deps.createShield(
        id,
        () => {
          const ownerId = this.#shieldOwnerEnvId;
          if (!ownerId) return;
          try {
            this.takeover(ownerId, 'human', 'agent');
          } catch (err) {
            console.warn(
              '[lease-coordinator] shield takeover failed:',
              err instanceof Error ? err.message : String(err),
            );
          }
        },
        () => {
          const ownerId = this.#shieldOwnerEnvId;
          if (!ownerId) return;
          try {
            this.finishAgentSession(ownerId, 'human');
          } catch (err) {
            console.warn('[lease-coordinator] shield finish failed:', err instanceof Error ? err.message : String(err));
          }
        },
        () => {
          const ownerId = this.#shieldOwnerEnvId;
          if (!ownerId) return;
          this.#deps.onOpenInspector?.(ownerId, 'events');
        },
      );
    }
    if (!this.#sharedShield) return;
    this.#shieldOwnerEnvId = id;
    this.#shieldDetachedAt = 0;
    this.#sharedShield.setShowControlPill?.(this.#showControlPill);
    this.#sharedShield.setTheme?.(this.#shieldTheme);
    this.#sharedShield.setDockAnchor?.(this.#shieldDockAnchor);
    this.#sharedShield.setMode?.('agent');
    this.#sharedShield.setCallerLabel(lease?.label ?? session?.label);
    this.#pushSession(id, agentControlling ? 'acting' : (session?.phase ?? 'thinking'));
    this.#sharedShield.setVisible(this.#deps.getViewVisible());
    const shieldBounds = this.#deps.getShieldBounds ? this.#deps.getShieldBounds(id) : this.#deps.getPageBounds();
    this.#deps.attachAndRaiseShield(this.#sharedShield, shieldBounds);
  }

  /** 将 AI 正在执行的视口坐标/控件矩形同步给当前可见的透明遮罩层绘制轨迹动画，并记录最近步骤。 */
  showVisualAction(id: string, action: ShieldVisualAction): void {
    const safeLabel = action.label ? redactShieldText(action.label, 48) : undefined;
    const safeAction: ShieldVisualAction = safeLabel !== undefined ? { ...action, label: safeLabel } : action;
    const session = this.#agentSessions.get(id);
    if (session?.active) {
      const now = this.#now();
      session.lastActivityAt = now;
      const stepLabel = this.#formatVisualStepLabel(safeAction);
      if (safeLabel) session.lastAction = safeLabel;
      if (stepLabel) {
        this.#appendStep(id, stepLabel, 'info', undefined, now);
      }
      this.#pushSession(id);
    }
    if (this.#deps.getSelectedId() !== id) return;
    const split = Boolean(this.#deps.isSpaceSplit?.(id));
    if (!split && this.#deps.getActiveSpace(id) !== 'agent') return;
    if (!this.#deps.getViewVisible() || !this.isAgentOperating(id)) return;
    if (this.#shieldOwnerEnvId !== id) return;
    this.#sharedShield?.showAction?.(safeAction);
  }

  acquire(
    id: string,
    owner: 'agent' | 'human',
    label?: string,
    space: SpaceId = 'agent',
    existingLeaseId?: string,
  ): LeaseHandle {
    const env = this.#deps.getEnvironment(id);
    if (!env) throw Object.assign(new Error(`unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
    if (space !== 'agent') {
      throw Object.assign(new Error('Person Space 不需要 lease'), { code: 'BAD_REQUEST' });
    }
    this.#deps.touch(id);
    const now = this.#now();
    const ttl = this.#ttl();
    const current = this.#leases.get(id);
    if (current && current.expiresAt > now) {
      // 同一 owner 续租：agent 必须出示匹配 leaseId，防止多 Agent 互相拿到同一 leaseId 并提前误释放
      if (current.owner === owner) {
        if (owner === 'agent' && existingLeaseId !== current.leaseId) {
          throw this.#activeLeaseBusyError(id, current, now, 'acquire');
        }
        current.expiresAt = renewLease(env, current.leaseId, ttl, now).leaseExpiresAt ?? now + ttl;
        if (label) current.label = label;
        this.syncShield(id, { createIfMissing: owner === 'agent' });
        this.#scheduleWatch();
        this.#deps.onChange();
        return current;
      }
      // 仅当审批策略为 auto 且 agent 接入时可自动接管；其余返回带上下文的 ENV_BUSY 指引
      if (owner !== 'agent' || this.#controlMode(id) !== 'auto') {
        throw this.#activeLeaseBusyError(id, current, now, 'acquire');
      }
      this.#deps.recordEvent('control.autoTakeover', `agent 按审批策略从 ${current.owner} 接管 ${id}`, 'agent', id);
    } else if (owner === 'agent' && this.#humanTakeovers.has(id)) {
      // 跨 60s 租约 TTL 持久锁定：ask 策略下绝不允许 Agent 在人工接管 60s 后静默抢回控制权
      if (this.#controlMode(id) !== 'auto') {
        const persistentLease: LeaseHandle = {
          environmentId: id,
          space: 'agent',
          owner: 'human',
          label: current?.label ?? 'human',
          leaseId: current?.leaseId ?? '',
          expiresAt: current?.expiresAt ?? now,
        };
        throw this.#activeLeaseBusyError(id, persistentLease, now, 'acquire', { persistentTakeover: true });
      }
      this.#deps.recordEvent('control.autoTakeover', `agent 按审批策略从 human 接管 ${id}`, 'agent', id);
      this.#humanTakeovers.delete(id);
    }
    const acquired = acquireLease(
      { ...env, owner: 'none', leaseId: undefined, leaseExpiresAt: undefined },
      owner,
      crypto.randomUUID(),
      ttl,
      now,
    );
    const lease: LeaseHandle = {
      environmentId: id,
      space,
      owner: acquired.owner,
      label,
      leaseId: acquired.leaseId!,
      expiresAt: acquired.leaseExpiresAt!,
    };
    this.#leases.set(id, lease);
    if (owner === 'agent') {
      this.#humanTakeovers.delete(id);
      this.#clearPendingApproval(id);
      const existingSession = this.#agentSessions.get(id);
      const safeLabel = label ? redactShieldText(label, 56) : undefined;
      if (existingSession?.active) {
        if (!existingSession.sessionId) {
          existingSession.sessionId = crypto.randomUUID();
        }
        this.#reportedInactiveSessions.delete(existingSession.sessionId);
        existingSession.phase = 'acting';
        existingSession.lastActivityAt = now;
        existingSession.actionCount += 1;
        if (safeLabel) {
          existingSession.label = safeLabel;
        }
        lease.sessionId = existingSession.sessionId;
      } else {
        const sessionId = crypto.randomUUID();
        this.#recentSteps.delete(id);
        this.#agentSessions.set(id, {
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
    } else {
      const prevSession = this.#agentSessions.get(id);
      if (prevSession?.sessionId) this.#reportedInactiveSessions.delete(prevSession.sessionId);
      this.#agentSessions.delete(id);
      this.#recentSteps.delete(id);
    }
    this.#deps.onLeaseStateChanged?.(id, owner === 'agent');
    this.#deps.recordEvent('control.acquired', `${owner} acquired ${id}${label ? ` (${label})` : ''}`, owner, id);
    this.#deps.emitBusEvent('lease.changed', id, {
      owner,
      space,
      leaseId: lease.leaseId,
      ...(label ? { label } : {}),
    });
    this.syncShield(id, { createIfMissing: owner === 'agent' });
    this.#scheduleWatch();
    this.#deps.onChange();
    return lease;
  }

  release(
    id: string,
    leaseId: string,
    actor: 'agent' | 'human' = 'agent',
    options: { keepSession?: boolean; sessionId?: string } = {},
  ): ReleaseLeaseResult {
    const current = this.#leases.get(id);
    const session = this.#agentSessions.get(id);
    const now = this.#now();

    if (options.sessionId !== undefined) {
      const liveHumanLease =
        current && current.space === 'agent' && current.owner === 'human' && current.expiresAt > now;
      if (
        this.#humanTakeovers.has(id) ||
        liveHumanLease ||
        !session?.active ||
        session.sessionId !== options.sessionId
      ) {
        return { released: false, ignoredReason: 'session-superseded' };
      }
    }

    if (
      !current ||
      (actor === 'human' && this.#humanTakeovers.has(id) && current.owner === 'human' && current.expiresAt <= now)
    ) {
      if (actor === 'human' && this.#humanTakeovers.delete(id)) {
        if (current) this.#leases.delete(id);
        this.#deps.onLeaseStateChanged?.(id, false);
        this.#deps.recordEvent('control.released', `${actor} released ${id}`, actor, id);
        this.#deps.emitBusEvent('lease.changed', id, {
          owner: 'none',
          space: current?.space ?? 'agent',
        });
        this.syncShield(id);
        this.#scheduleWatch();
        this.#deps.onChange();
        return { released: true };
      }
      return { released: false };
    }
    const baseEnv = this.#deps.getEnvironment(id) ?? {
      id,
      name: id,
      storagePath: '',
      createdBy: 'human' as const,
      status: 'stopped' as const,
      headed: true,
      order: 0,
      createdAt: '',
      updatedAt: '',
      owner: 'none' as const,
      activeSpaceId: 'person' as const,
      spaces: [],
    };
    releaseLease(
      {
        ...baseEnv,
        owner: current.owner,
        leaseId: current.leaseId,
        leaseExpiresAt: current.expiresAt,
      },
      leaseId,
      now,
    );
    this.#leases.delete(id);
    if (actor === 'human' && current.owner === 'human') {
      this.#humanTakeovers.delete(id);
    }
    const keepSession = Boolean(options.keepSession && current.owner === 'agent' && actor === 'agent');
    if (keepSession && session?.active) {
      session.phase = 'thinking';
      session.lastActivityAt = now;
      if (session.sessionId) this.#reportedInactiveSessions.delete(session.sessionId);
    } else {
      if (session?.sessionId) this.#reportedInactiveSessions.delete(session.sessionId);
      this.#agentSessions.delete(id);
      this.#recentSteps.delete(id);
      if (session || current.owner === 'agent') {
        this.#lastEndedSummaries.set(id, {
          reason: actor === 'human' ? 'human-ended' : 'finished',
          ...((session?.label ?? current.label) ? { label: session?.label ?? current.label } : {}),
          ...(session?.lastAction ? { lastAction: session.lastAction } : {}),
          at: now,
        });
      }
    }
    this.#deps.onLeaseStateChanged?.(id, Boolean(keepSession && session?.active));
    this.#deps.recordEvent('control.released', `${actor} released ${id}`, actor, id);
    this.#deps.emitBusEvent('lease.changed', id, {
      owner: 'none',
      space: current.space,
    });
    this.syncShield(id);
    this.#scheduleWatch();
    this.#deps.onChange();
    return { released: true };
  }

  takeover(id: string, label = 'human', space: SpaceId = 'agent'): LeaseHandle {
    if (space !== 'agent') {
      throw Object.assign(new Error('只有 Agent Space 需要接管'), { code: 'BAD_REQUEST' });
    }
    const now = this.#now();
    const prevSession = this.#agentSessions.get(id);
    const current = this.#leases.get(id);
    if (prevSession?.sessionId) this.#reportedInactiveSessions.delete(prevSession.sessionId);
    const hadSession = this.#agentSessions.delete(id);
    this.#recentSteps.delete(id);
    this.#clearPendingApproval(id, 'APPROVAL_REJECTED', `人工已接管环境 ${id}，审批请求已取消`);
    if (current || hadSession) {
      this.#lastEndedSummaries.set(id, {
        reason: 'human-takeover',
        ...((prevSession?.label ?? current?.label) ? { label: prevSession?.label ?? current?.label } : {}),
        ...(prevSession?.lastAction ? { lastAction: prevSession.lastAction } : {}),
        at: now,
      });
      if (current) this.#leases.delete(id);
      this.#deps.recordEvent(
        'control.takeover',
        `human took over ${id} from ${current?.owner ?? 'agent'}`,
        'human',
        id,
      );
      // 立刻撤掉遮罩，别让人接管完还得再点一次
      this.syncShield(id);
    }
    this.#humanTakeovers.add(id);
    const lease = this.acquire(id, 'human', label, space);
    if (this.#deps.getSelectedId() === id && !this.#deps.isSpaceSplit?.(id)) {
      this.#deps.selectSpaceView(id, space);
    }
    return lease;
  }

  /** 显式续租：只推到期时间，leaseId 不变。 */
  renew(id: string, leaseId: string): LeaseHandle {
    const env = this.#deps.getEnvironment(id);
    if (!env) throw Object.assign(new Error(`unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
    const now = this.#now();
    const current = this.#leases.get(id);
    const denial = diagnoseLease({
      environmentId: id,
      lease: current,
      providedLeaseId: leaseId,
      space: current?.space ?? 'agent',
      now,
    });
    if (denial) throw this.#enrichLeaseDenial(denial, id, current, now, 'renew');
    const lease = current as LeaseHandle;
    const ttl = this.#ttl();
    lease.expiresAt = renewLease(env, leaseId, ttl, now).leaseExpiresAt ?? now + ttl;
    this.#deps.touch(id);
    this.syncShield(id, { createIfMissing: lease.owner === 'agent' });
    this.#scheduleWatch();
    this.#deps.onChange();
    return lease;
  }

  assertWritable(id: string, leaseId?: string, space: SpaceId = 'agent'): LeaseHandle {
    const now = this.#now();
    const lease = this.#leases.get(id);
    // 区分未取租约 / 所持 --lease 过期 / 人工接管 / 被其他显式或并发租约持有 / space 不对，不泄露 leaseId 本身
    const denial = diagnoseLease({ environmentId: id, lease, providedLeaseId: leaseId, space, now });
    if (denial) throw this.#enrichLeaseDenial(denial, id, lease, now, 'assertWritable');
    return lease as LeaseHandle;
  }

  /**
   * 输入类操作只能落在**当前激活的标签**上。
   *
   * 输入走 CDP 的 Input 域，作用于「正在显示的那个 webContents」——对非激活标签
   * 发点击，Chromium 会把它送给激活标签，静默点错地方。所以显式拒绝，先 `tab.select`。
   */
  assertActiveTab(id: string, ref?: TabRef, space: SpaceId = 'agent'): void {
    if (ref === undefined) return; // 缺省就是激活标签
    const tabs = this.#deps.getSpaceManager(id, space);
    if (!tabs) {
      throw Object.assign(new Error(`environment ${id} is not running`), {
        code: 'ENV_NOT_RUNNING',
      });
    }
    const resolved = tabs.resolveRef(ref);
    if (!resolved || resolved !== tabs.activeId) {
      throw Object.assign(
        new Error(`tab ${String(ref)} 不是当前激活标签，输入会落到激活标签上；先 tab.select 再操作`),
        {
          code: 'TAB_NOT_VISIBLE',
        },
      );
    }
  }

  /**
   * 输入类操作必须要求「页面真的画在屏幕上」。
   *
   * 视图挂在窗口上、但被界面**让开**（浮层 / 插件页占了内容区，渲染层调了 `setViewVisible(false)`）
   * 时，Chromium 一样把 CDP 输入丢掉——而这一次不是报错，是**挂到 RPC 60s 超时**。
   */
  assertInputOnScreen(id: string, space: SpaceId = 'agent'): void {
    const tabs = this.#deps.getSpaceManager(id, space);
    if (!tabs) {
      throw Object.assign(new Error(`environment ${id} is not running`), {
        code: 'ENV_NOT_RUNNING',
      });
    }
    // 后台环境或当前已借挂到永久隐藏宿主窗（attachedBelow）时，视图落在真实合成器表面上，放行输入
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

  /**
   * 让这个环境**此刻收得到输入**。返回 `true` = 是临时挂上去的，调用方用完要 `detachOperable`。
   *
   * - 启用永久隐藏宿主窗（`hasBackgroundHost()`）时：后台视图与被浮层/插件页让开的前台视图都挂到隐藏宿主窗，
   *   不碰主窗口内容区、不抢焦点、不再因设置页/插件全屏页/隐藏态浮层报 `ENV_NOT_VISIBLE`。
   * - 未启用隐藏宿主窗（单测桩 / 旧主窗 `'below'` 槽模式）时：保持原双护栏语义。
   */
  ensureOperable(id: string, space: SpaceId = 'agent'): boolean {
    const tabs = this.#deps.getSpaceManager(id, space);
    if (!tabs) {
      throw Object.assign(new Error(`environment ${id} is not running`), {
        code: 'ENV_NOT_RUNNING',
      });
    }
    const usesBackgroundHost = Boolean(this.#deps.hasBackgroundHost?.());
    if (tabs.showing) {
      if (!usesBackgroundHost || tabs.viewVisible) return false;
      // 主窗口当前页正被浮层/设置页/插件全屏页让开：临时借挂到隐藏宿主窗执行，不惊动主窗口
      if (!tabs.attachBelow()) return false;
      this.#deps.recordEvent('input.backgroundAttach', `${id} 临时借挂到隐藏宿主窗以绕过界面让开`, 'system', id);
      return true;
    }

    if (usesBackgroundHost) {
      if (!tabs.attachBelow()) return false;
      this.#deps.recordEvent('input.backgroundAttach', `${id} 临时挂到隐藏宿主窗以便接收输入`, 'system', id);
      return true;
    }

    const selectedId = this.#deps.getSelectedId();
    const selected = selectedId ? this.#deps.getSpaceManager(selectedId) : undefined;
    if (selected && !selected.viewVisible) {
      throw Object.assign(new Error(`界面上有浮层挡着页面区域，这时不能把后台环境挂上来操作；先关掉浮层`), {
        code: 'ENV_NOT_VISIBLE',
      });
    }
    if (!tabs.attachBelow()) return false;
    // 焦点必须马上还给显示中的那个环境。窗口不在前台时用焦点仿真，不能把应用拉上来。
    this.#deps.restoreDisplayedFocus(selected);
    this.#deps.recordEvent('input.backgroundAttach', `${id} 临时挂到最底层以便接收输入`, 'system', id);
    return true;
  }

  /** 摘掉 `ensureOperable` 临时挂上去的视图。 */
  detachOperable(id: string, space: SpaceId = 'agent'): void {
    this.#deps.getSpaceManager(id, space)?.detachBelow();
  }

  /**
   * 后台视图刚附到底层时，renderer 可能还没拿到布局尺寸（innerWidth/Height = 0）。
   * 给一次临时视口，动作完成后调用方负责清掉。
   */
  async prepareBackgroundInput(id: string, space: SpaceId = 'agent', tab?: TabRef): Promise<boolean> {
    const tabs = this.#deps.getSpaceManager(id, space);
    const controller = tab !== undefined && tabs?.controllerFor ? tabs.controllerFor(tab) : tabs?.controller();
    if (!controller) return false;
    const size = (await controller.evaluate('({ width: innerWidth, height: innerHeight })').catch(() => null)) as {
      width?: number;
      height?: number;
    } | null;
    if ((size?.width ?? 0) > 0 && (size?.height ?? 0) > 0) return false;
    const viewport = this.#deps.getViewportSize();
    await controller.emulateViewport(Math.max(1, viewport.width), Math.max(1, viewport.height)).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    return true;
  }

  async clearBackgroundInput(id: string, space: SpaceId = 'agent', tab?: TabRef): Promise<void> {
    const tabs = this.#deps.getSpaceManager(id, space);
    await (tab !== undefined && tabs?.controllerFor ? tabs.controllerFor(tab) : tabs?.controller())
      ?.clearEmulatedViewport()
      .catch(() => {});
  }

  /**
   * 统一输入上下文协作者：后台临时挂载 → 校验在屏/激活标签 → 仿真焦点 → 必要时补齐后台视口 → 执行并确保回收。
   */
  async withInputContext<T>(
    id: string,
    space: SpaceId,
    tab: TabRef | undefined,
    fn: () => Promise<T>,
    options: { focusForInput?: () => Promise<void> } = {},
  ): Promise<T> {
    const temporary = this.ensureOperable(id, space);
    let emulatedViewport = false;
    try {
      this.assertInputOnScreen(id, space);
      this.assertActiveTab(id, tab, space);
      if (options.focusForInput) await options.focusForInput();
      else if (this.#deps.focusForInput) await this.#deps.focusForInput(id, space);
      if (temporary) emulatedViewport = await this.prepareBackgroundInput(id, space);
      return await fn();
    } finally {
      if (emulatedViewport) await this.clearBackgroundInput(id, space);
      if (temporary) this.detachOperable(id, space);
    }
  }

  /**
   * 统一截图上下文协作者（供 RPC screenshot / batch / evidence / 插件 browser.screenshot 复用）：
   * 后台或隐藏态临时挂载 → 唤醒焦点仿真合成器 → 必要时补齐临时视口（支持指定非激活后台 tabRef） → 截图并确保回收。
   */
  async withScreenshotContext<T>(id: string, space: SpaceId = 'agent', fn: () => Promise<T>, tab?: TabRef): Promise<T> {
    const temporary = this.ensureOperable(id, space);
    let emulatedViewport = false;
    try {
      await this.#deps.ensureRenderFocus?.(id, space);
      if (temporary || tab !== undefined) emulatedViewport = await this.prepareBackgroundInput(id, space, tab);
      return await fn();
    } finally {
      if (emulatedViewport) await this.clearBackgroundInput(id, space, tab);
      if (temporary) this.detachOperable(id, space);
    }
  }

  #appendStep(id: string, label: string, tone: ShieldStepTone, detail: string | undefined, at: number): void {
    const existing = this.#recentSteps.get(id) ?? [];
    const next = normalizeShieldSteps([...existing, { label, ...(detail ? { detail } : {}), at, tone }]);
    this.#recentSteps.set(id, next);
  }

  #pushSession(id: string, phaseOverride?: ShieldPhase): void {
    if (this.#shieldOwnerEnvId !== id || !this.#sharedShield) return;
    const session = this.#agentSessions.get(id);
    const now = this.#now();
    this.#sharedShield.setSession?.({
      phase: phaseOverride ?? session?.phase ?? 'thinking',
      startedAt: session?.startedAt ?? now,
      lastActivityAt: session?.lastActivityAt ?? now,
      lastAction: session?.lastAction,
      actionCount: session?.actionCount ?? 1,
      recentSteps: [...(this.#recentSteps.get(id) ?? [])],
    });
  }

  #formatVisualStepLabel(action: ShieldVisualAction): string | undefined {
    if (action.label) {
      if (/^(click|fill|hover|move|点击|输入|悬停)\b/i.test(action.label)) return action.label;
      return `${action.kind}("${action.label}")`;
    }
    if (action.kind === 'move') return undefined;
    if (action.kind === 'click') return '点击页面';
    if (action.kind === 'fill') return '输入内容';
    return '悬停元素';
  }

  #remainingSeconds(expiresAt: number, now: number): number {
    return Math.max(1, Math.ceil((expiresAt - now) / 1000));
  }

  #clearPendingApproval(id: string, rejectCode?: 'APPROVAL_REJECTED', message?: string): boolean {
    const pending = this.#pendingApprovals.get(id);
    if (!pending) return false;
    this.#pendingApprovals.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (rejectCode && pending.reject) {
      pending.reject(Object.assign(new Error(message ?? `环境 ${id} 的审批请求已取消`), { code: rejectCode }));
    }
    return true;
  }

  #scheduleWatch(): void {
    const now = this.#now();
    const threshold = this.#longInactiveMs();
    let earliest: number | undefined;
    const consider = (deadline: number) => {
      if (!Number.isFinite(deadline)) return;
      if (earliest === undefined || deadline < earliest) earliest = deadline;
    };
    for (const lease of this.#leases.values()) {
      if (lease.expiresAt > now) consider(lease.expiresAt);
    }
    for (const [id, session] of this.#agentSessions) {
      if (!session.active || !session.sessionId || this.#reportedInactiveSessions.has(session.sessionId)) continue;
      const lease = this.#leases.get(id);
      const hasLiveAgentLease = Boolean(lease && lease.owner === 'agent' && lease.expiresAt > now);
      if (hasLiveAgentLease) continue;
      const inactiveAt = session.lastActivityAt + threshold;
      if (inactiveAt > now) consider(inactiveAt);
    }
    if (earliest === undefined) {
      if (this.#watchTimer) {
        clearTimeout(this.#watchTimer);
        this.#watchTimer = undefined;
        this.#watchDeadline = undefined;
      }
      return;
    }
    if (this.#watchTimer && this.#watchDeadline === earliest) return;
    if (this.#watchTimer) clearTimeout(this.#watchTimer);
    this.#watchDeadline = earliest;
    const delay = Math.max(1, Math.min(earliest - now, MAX_TIMEOUT_MS));
    this.#watchTimer = setTimeout(() => this.#onWatchTimer(), delay);
    this.#watchTimer.unref?.();
  }

  #onWatchTimer(): void {
    this.#watchTimer = undefined;
    this.#watchDeadline = undefined;
    const pruned = this.pruneExpiredLeases();
    this.checkInactiveTransitions();
    if (pruned > 0) this.#deps.onChange();
    this.#scheduleWatch();
  }

  #activeLeaseBusyError(
    id: string,
    lease: LeaseHandle,
    now: number,
    context: 'acquire' | 'assertHumanAgentWritable',
    options: { persistentTakeover?: boolean } = {},
  ): Error {
    const remainingSec = this.#remainingSeconds(lease.expiresAt, now);
    if (lease.owner === 'human') {
      const holderLabel = lease.label || 'human';
      if (options.persistentTakeover) {
        return Object.assign(new Error(`环境 ${id} 正处于人工接管中（标签：${holderLabel}，等待人工交还）`), {
          code: 'ENV_BUSY',
          reason: 'user_takeover',
          details: {
            hint: `当前环境已由人工接管（标签：${holderLabel}）。请停止写入并等待用户在桌面端交还控制权，切勿强抢。`,
            remedy: 'warren env list',
            data: { holderOwner: 'human', holderLabel, persistentTakeover: true, context },
          },
        });
      }
      return Object.assign(new Error(`环境 ${id} 正处于人工接管中（标签：${holderLabel}，剩余 ${remainingSec}s）`), {
        code: 'ENV_BUSY',
        reason: 'user_takeover',
        details: {
          hint: `当前环境已由人工接管（标签：${holderLabel}，剩余 ${remainingSec}s）。请停止写入并等待用户在桌面端交还控制权，切勿强抢。`,
          remedy: 'warren env list',
          data: { holderOwner: 'human', holderLabel, remainingSec, context },
        },
      });
    }
    const holderLabel = lease.label || 'agent';
    return Object.assign(
      new Error(`环境 ${id} 当前由显式或并发租约持有（标签：${holderLabel}，剩余 ${remainingSec}s）`),
      {
        code: 'ENV_BUSY',
        details: {
          hint: `当前环境由显式租约持有（标签：${holderLabel}，剩余 ${remainingSec}s）：若正是你刚才 acquire 的锁，请传入 --lease=<leaseId> 或先 warren env release ${id} --lease=<leaseId>；若是其他 Agent 正在操作，请等待或在桌面端核对，切勿强抢。`,
          remedy: 'warren env list',
          data: { holderOwner: lease.owner, holderLabel, remainingSec, context },
        },
      },
    );
  }

  #enrichLeaseDenial(
    denial: LeaseDenial,
    id: string,
    lease: LeaseHandle | undefined,
    now: number,
    context: 'assertWritable' | 'renew',
  ): Error {
    if (denial.reason === 'expired') {
      const expiredIso = new Date(denial.expiredAt ?? now).toISOString();
      return Object.assign(new Error(`环境 ${id} 所持 --lease 已于 ${expiredIso} 过期`), {
        code: denial.code,
        reason: denial.reason,
        ...(denial.expiredAt === undefined ? {} : { expiredAt: denial.expiredAt }),
        details: {
          hint: `所持 --lease 已过期（${expiredIso}）。请重新执行 warren env acquire ${id} 获取新租约并更新 --lease，或改用单命令自动租约模式（省略 --lease）。`,
          remedy: `warren env acquire ${id}`,
          data: { expiredAt: denial.expiredAt, context },
        },
      });
    }
    if (denial.reason === 'user_takeover') {
      const holderLabel = lease?.label || 'human';
      const remainingSec = lease ? this.#remainingSeconds(lease.expiresAt, now) : undefined;
      const ttlNote = remainingSec ? `，剩余 ${remainingSec}s` : '';
      return Object.assign(new Error(`环境 ${id} 的控制权已被人工接管（标签：${holderLabel}${ttlNote}）`), {
        code: denial.code,
        reason: denial.reason,
        details: {
          hint: `当前环境已由人工接管（标签：${holderLabel}${ttlNote}）。请停止写入并等待用户在桌面端交还控制权，切勿强抢。`,
          remedy: 'warren env list',
          data: { holderOwner: 'human', holderLabel, ...(remainingSec ? { remainingSec } : {}), context },
        },
      });
    }
    if (denial.reason === 'superseded') {
      const holderLabel = lease?.label || 'agent';
      const remainingSec = lease ? this.#remainingSeconds(lease.expiresAt, now) : undefined;
      const ttlNote = remainingSec ? `，剩余 ${remainingSec}s` : '';
      return Object.assign(new Error(`环境 ${id} 当前由显式或并发租约持有（标签：${holderLabel}${ttlNote}）`), {
        code: denial.code,
        reason: denial.reason,
        details: {
          hint: `当前环境由显式租约持有（标签：${holderLabel}${ttlNote}）：若正是你刚才 acquire 的锁，请传入 --lease=<leaseId> 或先 warren env release ${id} --lease=<leaseId>；若是其他 Agent 正在操作，请等待或在桌面端核对，切勿强抢。`,
          remedy: 'warren env list',
          data: {
            holderOwner: lease?.owner ?? 'agent',
            holderLabel,
            ...(remainingSec ? { remainingSec } : {}),
            context,
          },
        },
      });
    }
    if (denial.reason === 'wrong_space') {
      return Object.assign(new Error(denial.message), {
        code: denial.code,
        reason: denial.reason,
        details: {
          hint: 'Person Space 不需要 lease，只有 Agent Space 的写操作需要有效租约。',
          remedy: 'warren env list',
          data: { context },
        },
      });
    }
    return Object.assign(new Error(`环境 ${id} 当前没有活跃租约`), {
      code: denial.code,
      reason: denial.reason,
      details: {
        hint: `写操作需要有效的 Agent Space 租约：单条命令可省略 --lease（自动取锁），多步独占请先 warren env acquire ${id} --json 并透传 --lease=<leaseId>。`,
        remedy: `warren env acquire ${id}`,
        data: { context },
      },
    });
  }

  /** 这个环境此刻的控制权策略（环境级 > 全局）。判定是纯函数，见 domain/approval.ts。 */
  #controlMode(id: string): 'ask' | 'auto' {
    const config = this.#deps.getConfig(id);
    return controlModeFor({
      policy: this.#deps.getControlPolicy(),
      envApproval: config?.approval,
      createdBy: config?.createdBy ?? 'human',
    });
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : Date.now();
  }

  #longInactiveMs(): number {
    const custom = this.#deps.longInactiveMs;
    if (typeof custom === 'number' && Number.isFinite(custom) && custom > 0) return custom;
    return LONG_INACTIVE_MS;
  }

  #ttl(): number {
    if (this.#ttlOverrideMs !== undefined) return this.#ttlOverrideMs;
    return this.#deps.leaseTtlMs ? this.#deps.leaseTtlMs() : leaseTtlMs();
  }
}
