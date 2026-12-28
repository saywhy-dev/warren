import { controlModeFor } from '../domain/approval.ts';
import { DEFAULT_APP_SETTINGS } from '../domain/settings-defaults.ts';
import { resolveEffectiveSettings, type StartupEnvSnapshot } from '../domain/effective-settings.ts';
import { acquireLease, diagnoseLease, releaseLease, renewLease } from '../domain/environment.ts';
import type {
  ShieldDockAnchor,
  ShieldStepItem,
  ShieldStepTone,
  ShieldTheme,
  ShieldVisualAction,
} from '../input-shield.ts';
import { redactShieldText } from '../ui/input-shield-view.ts';
import type { TabManager } from '../tabs.ts';
import type {
  AccessMode,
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
import {
  applyFinishAgentSession,
  applySessionOnAcquire,
  applySessionOnRelease,
  assertActiveTabRef,
  assertAgentTabOperable,
  assertTabInputOnScreen,
  buildControlEndedSummary,
  clearBackgroundViewport,
  deriveControlSummary,
  isSessionSupersededForRelease,
  LeaseApprovalQueue,
  makeFallbackLeaseEnv,
  prepareBackgroundViewport,
  resolveAcquirePrecheck,
} from './lease-approval.ts';
import {
  buildActiveLeaseBusyError,
  buildActiveSessionBusyError,
  buildLeaseDenialError,
  type FinishSessionResult,
  type LeaseHandle,
  type ReleaseLeaseResult,
} from './lease-errors.ts';
import { LeaseShieldSync, type ShieldLike } from './lease-shield-sync.ts';

export type { FinishSessionResult, LeaseHandle, ReleaseLeaseResult, ShieldLike };

const DEFAULT_LEASE_TTL_MS = 60_000;
const MAX_LEASE_TTL_MS = 10 * 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
/** Agent 托管会话处于等待下一步且无新动作的提醒阈值（仅标记提醒，绝不强拆会话）。 */
export const LONG_INACTIVE_MS = 5 * 60_000;

/**
 * Lease TTL 单一解析入口（委托 `resolveEffectiveSettings`，禁止散读 `process.env`）。
 */
export function leaseTtlMs(startupEnv?: StartupEnvSnapshot): number {
  if (!startupEnv) return DEFAULT_LEASE_TTL_MS;
  return resolveEffectiveSettings(DEFAULT_APP_SETTINGS, startupEnv).effectiveLeaseTtlMs;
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

export interface LeaseCoordinatorDeps {
  getEnvironment: (id: string) => Environment | undefined;
  getConfig: (id: string) => EnvironmentConfig | undefined;
  getControlPolicy: () => ControlPolicy;
  getAccessMode?: () => AccessMode;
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
  /** 最近一次人工接管标记，直到人工释放/结束或新 Agent 按 auto 策略合法接管前保持 `'human-takeover'`。 */
  #humanTakeovers = new Set<string>();
  /** 最近一次托管结束摘要（供 UI 展示正常结束 / 人工结束 / 人工接管）。 */
  #lastEndedSummaries = new Map<string, ControlEndedSummary>();
  /** 独立于环境休眠开关的轻量单一定时器：按最近租约到期或 5min 失活提醒截止点精确调度。 */
  #watchTimer?: ReturnType<typeof setTimeout>;
  #watchDeadline?: number;
  #ttlOverrideMs?: number;
  #approvals: LeaseApprovalQueue;
  #shield: LeaseShieldSync;

  constructor(deps: LeaseCoordinatorDeps) {
    this.#deps = deps;
    this.#approvals = new LeaseApprovalQueue({
      now: () => this.#now(),
      longInactiveMs: () => this.#longInactiveMs(),
      recordEvent: (type, message, actor, envId) => this.#deps.recordEvent(type, message, actor, envId),
      onChange: () => this.#deps.onChange(),
      onApprovedCleanup: (id) => this.#cleanupAfterApproval(id),
    });
    this.#shield = new LeaseShieldSync({
      getSelectedId: () => this.#deps.getSelectedId(),
      getActiveSpace: (id) => this.#deps.getActiveSpace(id),
      isSpaceSplit: deps.isSpaceSplit ? (id) => Boolean(this.#deps.isSpaceSplit?.(id)) : undefined,
      getViewVisible: () => this.#deps.getViewVisible(),
      getShieldBounds: deps.getShieldBounds ? (id) => this.#deps.getShieldBounds!(id) : undefined,
      getPageBounds: () => this.#deps.getPageBounds(),
      createShield: (id, onTakeover, onFinish, onOpenInspector) =>
        this.#deps.createShield(id, onTakeover, onFinish, onOpenInspector),
      attachAndRaiseShield: (shield, bounds) => this.#deps.attachAndRaiseShield(shield, bounds),
      detachShield: (shield) => this.#deps.detachShield(shield),
      onTakeover: (ownerId) => this.#handleShieldTakeover(ownerId),
      onFinish: (ownerId) => this.#handleShieldFinish(ownerId),
      onOpenInspector: deps.onOpenInspector ? (ownerId, tab) => this.#deps.onOpenInspector?.(ownerId, tab) : undefined,
      now: () => this.#now(),
    });
  }

  setLeaseTtlMs(ms?: number): void {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
      this.#ttlOverrideMs = Math.max(30_000, Math.min(Math.floor(ms), MAX_LEASE_TTL_MS));
      return;
    }
    this.#ttlOverrideMs = undefined;
  }

  setShowControlPill(show: boolean): void {
    this.#shield.setShowControlPill(show);
  }

  setShieldTheme(theme: ShieldTheme): void {
    this.#shield.setTheme(theme);
  }

  setShieldDockAnchor(anchor: ShieldDockAnchor): void {
    this.#shield.setDockAnchor(anchor);
  }

  recentSteps(id: string): ShieldStepItem[] {
    return this.#shield.recentSteps(id);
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
    this.#approvals.setAwaiting(id, info);
  }

  /** 挂起等待人工批准控制权；批准则 resolve，拒绝/接管/结束或超时则以对应错误码 reject。 */
  waitForControlApproval(
    id: string,
    info: { label?: string; action?: string } = {},
    timeoutMs = 60_000,
  ): Promise<void> {
    return this.#approvals.waitForApproval(id, info, timeoutMs);
  }

  /** 人工批准等待中的 Agent 控制权请求，并同步解除残留人工接管与 human 租约。 */
  approveAgentControl(id: string): { approved: boolean } {
    return this.#approvals.approve(id);
  }

  /** 人工拒绝等待中的 Agent 控制权请求。 */
  rejectAgentControl(id: string): { rejected: boolean } {
    return this.#approvals.reject(id);
  }

  /** 由独立定时器或 `onSweep` 调用：检查跨过长时间无活动阈值的托管会话并触发一次 UI 刷新（绝不强拆会话）。 */
  checkInactiveTransitions(): boolean {
    const changed = this.#approvals.checkInactiveTransitions(this.#agentSessions.entries(), (id, now) => {
      const lease = this.#leases.get(id);
      return Boolean(lease && lease.owner === 'agent' && lease.expiresAt > now);
    });
    if (changed) this.#deps.onChange();
    this.#scheduleWatch();
    return changed;
  }

  /** 控制权与托管会话细分摘要（唯一单源派生，绝不伪造动作或强杀长任务）。 */
  controlSummary(id: string): ControlSummary {
    return deriveControlSummary({
      now: this.#now(),
      longInactiveMs: this.#longInactiveMs(),
      controlMode: this.#controlMode(id),
      hasInFlightCommand: Boolean(this.#deps.hasInFlightCommand?.(id)),
      isHumanTakeover: this.#humanTakeovers.has(id),
      lease: this.liveLease(id),
      session: this.#agentSessions.get(id),
      lastEndedSummary: this.#lastEndedSummaries.get(id),
      pendingApproval: this.#approvals.pendingOf(id),
    });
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
    this.#approvals.clearInactiveReported(session.sessionId);
    this.#shield.appendStep(id, safeLabel, options.tone ?? 'info', options.detail, now);
    this.#scheduleWatch();
    this.#shield.pushSession(id, session);
  }

  /** 刷新已激活的 Agent 托管会话活跃时间（只读观测如 snapshot/read 时保活，不创建新会话）。 */
  touchAgentSession(id: string, actionText?: string): void {
    const session = this.#agentSessions.get(id);
    if (!session?.active) return;
    const now = this.#now();
    session.lastActivityAt = now;
    this.#approvals.clearInactiveReported(session.sessionId);
    if (actionText) {
      const safeAction = redactShieldText(actionText, 56);
      if (safeAction) {
        session.lastAction = safeAction;
        this.#shield.appendStep(id, safeAction, 'info', undefined, now);
      }
    }
    this.#scheduleWatch();
    this.#shield.pushSession(id, session);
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
    const result = applyFinishAgentSession(id, actor, options, this.#now(), {
      leases: this.#leases,
      sessions: this.#agentSessions,
      humanTakeovers: this.#humanTakeovers,
      lastEndedSummaries: this.#lastEndedSummaries,
      approvals: this.#approvals,
      clearSteps: (envId) => this.#shield.clearSteps(envId),
      emitLeaseCleared: (space) => this.#deps.emitBusEvent('lease.changed', id, { owner: 'none', space }),
    });
    if (!result.finished) return result;
    this.#deps.onLeaseStateChanged?.(id, false);
    this.#deps.recordEvent('agent.session.finished', `${actor} 结束了 ${id} 的 Agent 托管操作`, actor, id);
    this.syncShield(id);
    this.#scheduleWatch();
    this.#deps.onChange();
    return result;
  }

  /** 显式清理所有已过期租约并同步护盾/降频状态（由独立定时器、定时清扫或写路径调用，不放在读路径里）。 */
  pruneExpiredLeases(): number {
    const now = this.#now();
    let pruned = 0;
    for (const [id, lease] of this.#leases) {
      if (lease.expiresAt <= now) {
        this.#expireLease(id, lease);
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
      this.#expireLease(id, lease);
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
      throw buildActiveLeaseBusyError(id, lease, now, 'assertHumanAgentWritable');
    }
    const session = this.#agentSessions.get(id);
    if (session?.active) {
      throw buildActiveSessionBusyError(id, session.label || 'agent', 'assertHumanAgentWritable');
    }
  }

  shieldAttached(id: string): boolean {
    return this.#shield.isAttached(id);
  }

  repositionShield(id: string, bounds: ViewportRect): void {
    this.#shield.reposition(id, bounds);
  }

  setShieldVisible(id: string, visible: boolean): void {
    this.#shield.setVisible(id, visible);
  }

  detachShieldOnly(id: string): void {
    this.#shield.detachOnly(id);
  }

  clearEnv(id: string): void {
    const prevSession = this.#agentSessions.get(id);
    this.#approvals.clearInactiveReported(prevSession?.sessionId);
    this.#leases.delete(id);
    this.#agentSessions.delete(id);
    this.#approvals.clearPending(id, 'APPROVAL_REJECTED', `环境 ${id} 已清理，审批请求已取消`);
    this.#humanTakeovers.delete(id);
    this.#lastEndedSummaries.delete(id);
    this.#shield.clearSteps(id);
    this.#deps.onLeaseStateChanged?.(id, false);
    this.#shield.detachOnly(id);
    this.#scheduleWatch();
  }

  /** 销毁协作者：清理独立定时器、全部挂起审批句柄以及共享输入护盾视图。 */
  dispose(): void {
    if (this.#watchTimer) {
      clearTimeout(this.#watchTimer);
      this.#watchTimer = undefined;
      this.#watchDeadline = undefined;
    }
    this.#approvals.dispose();
    this.destroyShield();
  }

  /** 回收长时间脱离屏幕的闲置输入护盾视图（`idleMs = 0` 立即回收未挂载护盾）。 */
  reclaimIdleShield(idleMs = 0): number {
    return this.#shield.reclaimIdle(idleMs);
  }

  /** 应用退出前彻底销毁全局共享输入护盾视图。 */
  destroyShield(): void {
    this.#shield.destroy();
  }

  /** 返回当前共享护盾进程的归因信息（未创建或已销毁时返回空数组）。 */
  shieldProcessInfos(): Array<{ pid: number; label: string }> {
    return this.#shield.processInfos();
  }

  /** 护盾只跟当前选中且处于 Agent 托管运行态的 Agent Space 走：空闲态与人工接管态绝不挂载遮罩。 */
  syncShield(id: string, options: { createIfMissing?: boolean } = {}): void {
    const lease = this.#leases.get(id);
    const agentControlling = Boolean(
      lease && lease.space === 'agent' && lease.owner === 'agent' && lease.expiresAt > this.#now(),
    );
    this.#shield.sync(
      id,
      { agentControlling, leaseLabel: lease?.label, session: this.#agentSessions.get(id) },
      options,
    );
  }

  /** 将 AI 正在执行的视口坐标/控件矩形同步给当前可见的透明遮罩层绘制轨迹动画，并记录最近步骤。 */
  showVisualAction(id: string, action: ShieldVisualAction): void {
    this.#shield.showVisualAction(id, action, this.#agentSessions.get(id), this.isAgentOperating(id));
  }

  /** 主帧导航或页面切换时立刻清除护盾残留的锁定框与光标轨迹。 */
  clearVisualTraces(id: string): void {
    this.#shield.clearVisualTraces(id);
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
    if (space !== 'agent') throw Object.assign(new Error('Person Space 不需要 lease'), { code: 'BAD_REQUEST' });
    this.#deps.touch(id);
    const now = this.#now();
    const ttl = this.#ttl();
    const current = this.#leases.get(id);
    const renewed = resolveAcquirePrecheck(id, env, owner, label, current, now, ttl, existingLeaseId, {
      controlMode: (envId) => this.#controlMode(envId),
      hasHumanTakeover: (envId) => this.#humanTakeovers.has(envId),
      clearHumanTakeover: (envId) => void this.#humanTakeovers.delete(envId),
      recordAutoTakeover: (fromOwner) =>
        this.#deps.recordEvent('control.autoTakeover', `agent 按审批策略从 ${fromOwner} 接管 ${id}`, 'agent', id),
      afterRenew: () => {
        this.syncShield(id, { createIfMissing: owner === 'agent' });
        this.#scheduleWatch();
        this.#deps.onChange();
      },
    });
    if (renewed) return renewed;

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
    applySessionOnAcquire(id, lease, owner, label, now, {
      sessions: this.#agentSessions,
      humanTakeovers: this.#humanTakeovers,
      approvals: this.#approvals,
      clearSteps: (envId) => this.#shield.clearSteps(envId),
    });
    this.#deps.onLeaseStateChanged?.(id, owner === 'agent');
    this.#deps.recordEvent('control.acquired', `${owner} acquired ${id}${label ? ` (${label})` : ''}`, owner, id);
    this.#deps.emitBusEvent('lease.changed', id, { owner, space, leaseId: lease.leaseId, ...(label ? { label } : {}) });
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
        isSessionSupersededForRelease(this.#humanTakeovers.has(id), Boolean(liveHumanLease), session, options.sessionId)
      ) {
        return { released: false, ignoredReason: 'session-superseded' };
      }
    }

    if (
      !current ||
      (actor === 'human' && this.#humanTakeovers.has(id) && current.owner === 'human' && current.expiresAt <= now)
    ) {
      return this.#releaseExpiredHumanTakeover(id, current, actor);
    }
    releaseLease(
      {
        ...makeFallbackLeaseEnv(id),
        ...this.#deps.getEnvironment(id),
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
    applySessionOnRelease(id, current.owner, current.label, session, actor, keepSession, now, {
      sessions: this.#agentSessions,
      lastEndedSummaries: this.#lastEndedSummaries,
      approvals: this.#approvals,
      clearSteps: (envId) => this.#shield.clearSteps(envId),
    });
    this.#deps.onLeaseStateChanged?.(id, Boolean(keepSession && session?.active));
    this.#deps.recordEvent('control.released', `${actor} released ${id}`, actor, id);
    this.#deps.emitBusEvent('lease.changed', id, { owner: 'none', space: current.space });
    this.syncShield(id);
    this.#scheduleWatch();
    this.#deps.onChange();
    return { released: true };
  }

  takeover(id: string, label = 'human', space: SpaceId = 'agent'): LeaseHandle {
    if (space !== 'agent') throw Object.assign(new Error('只有 Agent Space 需要接管'), { code: 'BAD_REQUEST' });
    const now = this.#now();
    const prevSession = this.#agentSessions.get(id);
    const current = this.#leases.get(id);
    this.#approvals.clearInactiveReported(prevSession?.sessionId);
    const hadSession = this.#agentSessions.delete(id);
    this.#shield.clearSteps(id);
    this.#approvals.clearPending(id, 'APPROVAL_REJECTED', `人工已接管环境 ${id}，审批请求已取消`);
    if (current || hadSession) {
      this.#lastEndedSummaries.set(
        id,
        buildControlEndedSummary('human-takeover', now, prevSession?.label ?? current?.label, prevSession?.lastAction),
      );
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
    if (denial) throw buildLeaseDenialError(denial, id, current, now, 'renew');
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
    if (denial) throw buildLeaseDenialError(denial, id, lease, now, 'assertWritable');
    return lease as LeaseHandle;
  }

  /** 输入类操作只能落在**当前激活的标签**上，显式拒绝非激活标签以防 CDP 静默点错。 */
  assertActiveTab(id: string, ref?: TabRef, space: SpaceId = 'agent'): void {
    assertActiveTabRef(this.#deps.getSpaceManager(id, space), id, ref);
  }

  /** 输入类操作必须要求「页面真的画在屏幕上」（后台或已借挂到隐藏宿主窗除外）。 */
  assertInputOnScreen(id: string, space: SpaceId = 'agent'): void {
    assertTabInputOnScreen(this.#deps.getSpaceManager(id, space), id);
  }

  /** 让环境此刻收得到输入。返回 `true` = 是临时挂上去的，调用方用完要 `detachOperable`。 */
  ensureOperable(id: string, space: SpaceId = 'agent'): boolean {
    return assertAgentTabOperable(
      this.#deps.getSpaceManager(id, space),
      id,
      Boolean(this.#deps.hasBackgroundHost?.()),
      () => {
        const selectedId = this.#deps.getSelectedId();
        return selectedId ? this.#deps.getSpaceManager(selectedId) : undefined;
      },
      (selected) => this.#deps.restoreDisplayedFocus(selected as TabManagerLike | undefined),
      (message) => this.#deps.recordEvent('input.backgroundAttach', message, 'system', id),
    );
  }

  detachOperable(id: string, space: SpaceId = 'agent'): void {
    this.#deps.getSpaceManager(id, space)?.detachBelow();
  }

  /** 后台视图刚附到底层时 renderer 可能还没拿到布局尺寸，给一次临时视口。 */
  async prepareBackgroundInput(id: string, space: SpaceId = 'agent', tab?: TabRef): Promise<boolean> {
    const tabs = this.#deps.getSpaceManager(id, space);
    const controller = tab !== undefined && tabs?.controllerFor ? tabs.controllerFor(tab) : tabs?.controller();
    return prepareBackgroundViewport(controller, () => this.#deps.getViewportSize());
  }

  async clearBackgroundInput(id: string, space: SpaceId = 'agent', tab?: TabRef): Promise<void> {
    const tabs = this.#deps.getSpaceManager(id, space);
    const controller = tab !== undefined && tabs?.controllerFor ? tabs.controllerFor(tab) : tabs?.controller();
    await clearBackgroundViewport(controller);
  }

  /** 统一输入上下文协作者：后台临时挂载 → 校验在屏/激活标签 → 仿真焦点 → 必要时补齐后台视口 → 执行并确保回收。 */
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

  /** 统一截图上下文协作者：后台或隐藏态临时挂载 → 唤醒焦点仿真合成器 → 必要时补齐临时视口 → 截图并确保回收。 */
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

  #releaseExpiredHumanTakeover(
    id: string,
    current: LeaseHandle | undefined,
    actor: 'agent' | 'human',
  ): ReleaseLeaseResult {
    if (actor === 'human' && this.#humanTakeovers.delete(id)) {
      if (current) this.#leases.delete(id);
      this.#deps.onLeaseStateChanged?.(id, false);
      this.#deps.recordEvent('control.released', `${actor} released ${id}`, actor, id);
      this.#deps.emitBusEvent('lease.changed', id, { owner: 'none', space: current?.space ?? 'agent' });
      this.syncShield(id);
      this.#scheduleWatch();
      this.#deps.onChange();
      return { released: true };
    }
    return { released: false };
  }

  #expireLease(id: string, lease: LeaseHandle): void {
    this.#leases.delete(id);
    const session = this.#agentSessions.get(id);
    if (lease.owner === 'agent' && session?.active) {
      // 底层写锁自然到期时不强撤上层托管会话，平滑切入 thinking 避免长思考间隙闪烁消失
      session.phase = 'thinking';
    }
    this.#deps.onLeaseStateChanged?.(id, Boolean(session?.active));
    this.syncShield(id);
  }

  #cleanupAfterApproval(id: string): void {
    const clearedTakeover = this.#humanTakeovers.delete(id);
    const current = this.#leases.get(id);
    let clearedHumanLease = false;
    if (current && current.space === 'agent' && current.owner === 'human') {
      this.#leases.delete(id);
      clearedHumanLease = true;
      this.#deps.emitBusEvent('lease.changed', id, { owner: 'none', space: current.space });
    }
    if (clearedTakeover || clearedHumanLease) {
      this.#deps.onLeaseStateChanged?.(id, false);
      this.syncShield(id);
      this.#scheduleWatch();
    }
  }

  #handleShieldTakeover(ownerId: string): void {
    try {
      this.takeover(ownerId, 'human', 'agent');
    } catch (err) {
      console.warn('[lease-coordinator] shield takeover failed:', err instanceof Error ? err.message : String(err));
    }
  }

  #handleShieldFinish(ownerId: string): void {
    try {
      this.finishAgentSession(ownerId, 'human');
    } catch (err) {
      console.warn('[lease-coordinator] shield finish failed:', err instanceof Error ? err.message : String(err));
    }
  }

  #scheduleWatch(): void {
    const earliest = this.#approvals.findEarliestWatchDeadline(
      this.#leases.values(),
      this.#agentSessions.entries(),
      (id, now) => {
        const lease = this.#leases.get(id);
        return Boolean(lease && lease.owner === 'agent' && lease.expiresAt > now);
      },
    );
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
    const delay = Math.max(1, Math.min(earliest - this.#now(), MAX_TIMEOUT_MS));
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

  /** 这个环境此刻的控制权策略（环境级 > 全局）。判定是纯函数，见 domain/approval.ts。 */
  #controlMode(id: string): 'ask' | 'auto' {
    const config = this.#deps.getConfig(id);
    return controlModeFor({
      policy: this.#deps.getControlPolicy(),
      accessMode: this.#deps.getAccessMode?.(),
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
