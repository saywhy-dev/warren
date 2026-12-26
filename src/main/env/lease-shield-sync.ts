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
import type { AgentSessionState, SpaceId, ViewportRect } from '../../shared/types.ts';

export type ShieldLike = Pick<InputShield, 'attached' | 'setCallerLabel' | 'setVisible' | 'setBounds' | 'destroy'> & {
  setShowControlPill?: (show: boolean) => void;
  setMode?: (mode: ShieldMode) => void;
  setTheme?: (theme: ShieldTheme) => void;
  setDockAnchor?: (anchor: ShieldDockAnchor) => void;
  setSession?: (session: ShieldSessionSnapshot) => void;
  showAction?: (action: ShieldVisualAction) => void;
  clearTraces?: () => void;
  osProcessId?: number;
};

export interface LeaseShieldSyncDeps {
  getSelectedId: () => string | undefined;
  getActiveSpace: (id: string) => SpaceId;
  isSpaceSplit?: (id: string) => boolean;
  getViewVisible: () => boolean;
  getShieldBounds?: (id: string) => ViewportRect;
  getPageBounds: () => ViewportRect;
  createShield: (id: string, onTakeover: () => void, onFinish?: () => void, onOpenInspector?: () => void) => ShieldLike;
  attachAndRaiseShield: (shield: ShieldLike, bounds: ViewportRect) => void;
  detachShield: (shield: ShieldLike) => void;
  onTakeover: (ownerId: string) => void;
  onFinish: (ownerId: string) => void;
  onOpenInspector?: (ownerId: string, tab: 'events') => void;
  now: () => number;
}

function formatVisualStepLabel(action: ShieldVisualAction): string | undefined {
  if (action.label) {
    if (
      /^(click|dblclick|fill|hover|move|drag|drop|select|check|uncheck|focus|点击|双击|输入|悬停|拖拽|选择|勾选|聚焦)\b/i.test(
        action.label,
      )
    ) {
      return action.label;
    }
    return `${action.kind}("${action.label}")`;
  }
  if (action.kind === 'move') return undefined;
  if (action.kind === 'click') return '点击页面';
  if (action.kind === 'dblclick') return '双击页面';
  if (action.kind === 'fill') return '输入内容';
  if (action.kind === 'drag') return '拖拽元素';
  if (action.kind === 'select') return '选择选项';
  if (action.kind === 'check') return '切换勾选';
  if (action.kind === 'focus') return '聚焦元素';
  return '悬停元素';
}

/**
 * 全局单实例透明输入护盾同步协作者（封装护盾视图与每环境最近 5 条操作步骤）。
 * 同一时刻仅挂载到当前可见且处于 Agent 托管运行态的 Agent Space，零多余 WebGL 进程。
 */
export class LeaseShieldSync {
  #deps: LeaseShieldSyncDeps;
  #recentSteps = new Map<string, ShieldStepItem[]>();
  #sharedShield?: ShieldLike;
  #shieldOwnerEnvId?: string;
  #shieldDetachedAt = 0;
  #showControlPill = true;
  #shieldTheme: ShieldTheme = 'dark';
  #shieldDockAnchor: ShieldDockAnchor = 'bottom-center';

  constructor(deps: LeaseShieldSyncDeps) {
    this.#deps = deps;
  }

  setShowControlPill(show: boolean): void {
    this.#showControlPill = show;
    this.#sharedShield?.setShowControlPill?.(show);
  }

  setTheme(theme: ShieldTheme): void {
    this.#shieldTheme = theme;
    this.#sharedShield?.setTheme?.(theme);
  }

  setDockAnchor(anchor: ShieldDockAnchor): void {
    const next = normalizeDockAnchor(anchor);
    this.#shieldDockAnchor = next;
    this.#sharedShield?.setDockAnchor?.(next);
  }

  recentSteps(id: string): ShieldStepItem[] {
    return [...(this.#recentSteps.get(id) ?? [])];
  }

  appendStep(id: string, label: string, tone: ShieldStepTone, detail: string | undefined, at: number): void {
    const existing = this.#recentSteps.get(id) ?? [];
    const next = normalizeShieldSteps([...existing, { label, ...(detail ? { detail } : {}), at, tone }]);
    this.#recentSteps.set(id, next);
  }

  clearSteps(id: string): void {
    this.#recentSteps.delete(id);
  }

  isAttached(id: string): boolean {
    return Boolean(this.#sharedShield?.attached && this.#shieldOwnerEnvId === id);
  }

  reposition(id: string, bounds: ViewportRect): void {
    if (this.#sharedShield?.attached && this.#shieldOwnerEnvId === id) {
      this.#sharedShield.setBounds(bounds);
    }
  }

  setVisible(id: string, visible: boolean): void {
    if (this.#shieldOwnerEnvId === id) {
      this.#sharedShield?.setVisible(visible);
    }
  }

  detachOnly(id: string): void {
    if (this.#sharedShield && this.#shieldOwnerEnvId === id) {
      this.#deps.detachShield(this.#sharedShield);
      this.#shieldOwnerEnvId = undefined;
      this.#shieldDetachedAt = this.#deps.now();
    }
  }

  reclaimIdle(idleMs = 0): number {
    if (!this.#sharedShield || this.#shieldOwnerEnvId || this.#sharedShield.attached) return 0;
    if (idleMs > 0 && (this.#shieldDetachedAt <= 0 || this.#deps.now() - this.#shieldDetachedAt < idleMs)) return 0;
    this.destroy();
    return 1;
  }

  destroy(): void {
    if (!this.#sharedShield) return;
    this.#deps.detachShield(this.#sharedShield);
    this.#sharedShield.destroy();
    this.#sharedShield = undefined;
    this.#shieldOwnerEnvId = undefined;
    this.#shieldDetachedAt = 0;
  }

  processInfos(): Array<{ pid: number; label: string }> {
    const pid = this.#sharedShield?.osProcessId;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      return [{ pid, label: 'Agent 输入护盾' }];
    }
    return [];
  }

  pushSession(id: string, session: AgentSessionState | undefined, phaseOverride?: ShieldPhase): void {
    if (this.#shieldOwnerEnvId !== id || !this.#sharedShield) return;
    const now = this.#deps.now();
    this.#sharedShield.setSession?.({
      phase: phaseOverride ?? session?.phase ?? 'thinking',
      startedAt: session?.startedAt ?? now,
      lastActivityAt: session?.lastActivityAt ?? now,
      lastAction: session?.lastAction,
      actionCount: session?.actionCount ?? 1,
      recentSteps: [...(this.#recentSteps.get(id) ?? [])],
    });
  }

  sync(
    id: string,
    state: {
      agentControlling: boolean;
      leaseLabel?: string;
      session?: AgentSessionState;
    },
    options: { createIfMissing?: boolean } = {},
  ): void {
    const createIfMissing = options.createIfMissing ?? true;
    const agentOperating = state.agentControlling || Boolean(state.session?.active);
    const split = Boolean(this.#deps.isSpaceSplit?.(id));
    const active =
      this.#deps.getSelectedId() === id && (split || this.#deps.getActiveSpace(id) === 'agent') && agentOperating;
    if (!active) {
      if (this.#sharedShield && this.#shieldOwnerEnvId === id) {
        this.#sharedShield.setMode?.('idle');
        this.#deps.detachShield(this.#sharedShield);
        this.#shieldOwnerEnvId = undefined;
        this.#shieldDetachedAt = this.#deps.now();
      }
      return;
    }
    if (!this.#sharedShield && createIfMissing) {
      this.#sharedShield = this.#deps.createShield(
        id,
        () => {
          if (this.#shieldOwnerEnvId) this.#deps.onTakeover(this.#shieldOwnerEnvId);
        },
        () => {
          if (this.#shieldOwnerEnvId) this.#deps.onFinish(this.#shieldOwnerEnvId);
        },
        () => {
          if (this.#shieldOwnerEnvId) this.#deps.onOpenInspector?.(this.#shieldOwnerEnvId, 'events');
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
    this.#sharedShield.setCallerLabel(state.leaseLabel ?? state.session?.label);
    this.pushSession(id, state.session, state.agentControlling ? 'acting' : (state.session?.phase ?? 'thinking'));
    this.#sharedShield.setVisible(this.#deps.getViewVisible());
    const shieldBounds = this.#deps.getShieldBounds ? this.#deps.getShieldBounds(id) : this.#deps.getPageBounds();
    this.#deps.attachAndRaiseShield(this.#sharedShield, shieldBounds);
  }

  /** 将 AI 正在执行的视口坐标/控件矩形同步给当前可见的透明遮罩层绘制轨迹动画，并记录最近步骤。 */
  showVisualAction(
    id: string,
    action: ShieldVisualAction,
    session: AgentSessionState | undefined,
    agentOperating: boolean,
  ): void {
    const safeLabel = action.label ? redactShieldText(action.label, 48) : undefined;
    const safeAction: ShieldVisualAction = safeLabel !== undefined ? { ...action, label: safeLabel } : action;
    if (session?.active) {
      const now = this.#deps.now();
      session.lastActivityAt = now;
      const stepLabel = formatVisualStepLabel(safeAction);
      if (safeLabel) session.lastAction = safeLabel;
      if (stepLabel) {
        this.appendStep(id, stepLabel, 'info', undefined, now);
      }
      this.pushSession(id, session);
    }
    if (this.#deps.getSelectedId() !== id) return;
    const split = Boolean(this.#deps.isSpaceSplit?.(id));
    if (!split && this.#deps.getActiveSpace(id) !== 'agent') return;
    if (!this.#deps.getViewVisible() || !agentOperating) return;
    if (this.#shieldOwnerEnvId !== id) return;
    this.#sharedShield?.showAction?.(safeAction);
  }

  /** 页面发生主帧导航时立刻清除护盾上残留的锁定框与光标轨迹。 */
  clearVisualTraces(id: string): void {
    if (this.#shieldOwnerEnvId !== id) return;
    this.#sharedShield?.clearTraces?.();
  }
}
