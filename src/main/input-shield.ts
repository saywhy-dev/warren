import electron, { type WebContentsView } from 'electron';
import {
  buildShieldHtml,
  normalizeDockAnchor,
  normalizeShieldSteps,
  redactShieldText,
  type ShieldDockAnchor,
  type ShieldMode,
  type ShieldPhase,
  type ShieldSessionSnapshot,
  type ShieldStepItem,
  type ShieldTheme,
  type ShieldVisualAction,
} from './ui/input-shield-view.ts';
import type { WindowLayerManager } from './ui/layer-manager.ts';

export type {
  ShieldDockAnchor,
  ShieldMode,
  ShieldPhase,
  ShieldSessionSnapshot,
  ShieldStepItem,
  ShieldStepTone,
  ShieldTheme,
  ShieldVisualAction,
} from './ui/input-shield-view.ts';

function stepsEqual(a: readonly ShieldStepItem[], b: readonly ShieldStepItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.label !== right.label ||
      left.detail !== right.detail ||
      left.at !== right.at ||
      left.tone !== right.tone
    ) {
      return false;
    }
  }
  return true;
}

function requireElectron(): typeof import('electron') {
  const raw: unknown = electron;
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('electron runtime unavailable in current environment');
  }
  return raw as typeof import('electron');
}

/**
 * Agent 空间 Ardia `PowerUp + Halo` 物理光场透明输入护盾与液态玻璃灵动岛（渲染于 `'shield'` 原生槽位，零注入目标网页 DOM）：
 *
 * - 仅在 Agent 托管操作态（`mode === 'agent'`）按需挂载单实例；稳态使用 WebGL2 空心四边几何体裁剪与节流降功耗，
 *   不支持 WebGL2 时自动降级至纯 CSS 棱镜光环；
 * - 支持底部居中展开最近步骤流 ↔ 底部检查器展开时自动切换 `'top-right-compact'` 避让锚点；
 * - Agent Space 空闲或人工接管时不挂载护盾且彻底停帧，零误拦、零多余 GPU 开销。
 */
export class InputShield {
  #view: WebContentsView;
  #attached = false;
  #visible = true;
  #ready = false;
  #layers: WindowLayerManager;
  #callerLabel = 'Agent';
  #mode: ShieldMode = 'idle';
  #theme: ShieldTheme = 'dark';
  #dockAnchor: ShieldDockAnchor = 'bottom-center';
  #showControlPill = true;
  #phase: ShieldPhase = 'acting';
  #startedAt = 0;
  #lastActivityAt = 0;
  #lastAction?: string;
  #actionCount = 0;
  #recentSteps: ShieldStepItem[] = [];
  #onTakeover?: () => void;
  #onFinish?: () => void;
  #onOpenInspector?: () => void;

  constructor(options: {
    layers: WindowLayerManager;
    showControlPill?: boolean;
    theme?: ShieldTheme;
    dockAnchor?: ShieldDockAnchor;
    onTakeover?: () => void;
    onFinish?: () => void;
    onOpenInspector?: () => void;
    viewFactory?: () => WebContentsView;
  }) {
    this.#layers = options.layers;
    this.#showControlPill = options.showControlPill ?? true;
    this.#theme = options.theme ?? 'dark';
    this.#dockAnchor = normalizeDockAnchor(options.dockAnchor);
    this.#onTakeover = options.onTakeover;
    this.#onFinish = options.onFinish;
    this.#onOpenInspector = options.onOpenInspector;
    this.#view =
      options.viewFactory?.() ??
      new (requireElectron().WebContentsView)({
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
    this.#view.setBackgroundColor('#00000000');
    this.#view.webContents.on('will-navigate', (event, url) => {
      if (url.startsWith('warren-action://takeover')) {
        event.preventDefault();
        this.#onTakeover?.();
      } else if (url.startsWith('warren-action://finish')) {
        event.preventDefault();
        this.#onFinish?.();
      } else if (url.startsWith('warren-action://open-inspector')) {
        event.preventDefault();
        this.#onOpenInspector?.();
      }
    });
    this.#view.webContents.on('dom-ready', () => {
      this.#ready = true;
      this.#pushState();
    });
    void this.#view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildShieldHtml())}`);
  }

  get view(): WebContentsView {
    return this.#view;
  }

  get attached(): boolean {
    return this.#attached;
  }

  get mode(): ShieldMode {
    return this.#mode;
  }

  get dockAnchor(): ShieldDockAnchor {
    return this.#dockAnchor;
  }

  get osProcessId(): number | undefined {
    if (this.#view.webContents.isDestroyed()) return undefined;
    const pid = this.#view.webContents.getOSProcessId();
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  }

  setCallerLabel(label?: string): void {
    const next = redactShieldText(label, 24) || 'Agent';
    if (next === this.#callerLabel) return;
    this.#callerLabel = next;
    this.#pushState();
  }

  setMode(mode: ShieldMode): void {
    if (mode === this.#mode) return;
    this.#mode = mode;
    this.#pushState();
  }

  setTheme(theme: ShieldTheme): void {
    if (theme === this.#theme) return;
    this.#theme = theme;
    this.#pushState();
  }

  setDockAnchor(anchor: ShieldDockAnchor): void {
    const next = normalizeDockAnchor(anchor);
    if (next === this.#dockAnchor) return;
    this.#dockAnchor = next;
    this.#pushState();
  }

  setShowControlPill(show: boolean): void {
    if (this.#showControlPill === show) return;
    this.#showControlPill = show;
    this.#pushState();
  }

  setSession(session: ShieldSessionSnapshot): void {
    const nextAction = session.lastAction ? redactShieldText(session.lastAction, 56) : undefined;
    const nextSteps = normalizeShieldSteps(session.recentSteps);
    const unchanged =
      this.#phase === session.phase &&
      this.#startedAt === session.startedAt &&
      this.#lastActivityAt === session.lastActivityAt &&
      this.#lastAction === nextAction &&
      this.#actionCount === session.actionCount &&
      stepsEqual(this.#recentSteps, nextSteps);
    if (unchanged) return;
    this.#phase = session.phase;
    this.#startedAt = session.startedAt;
    this.#lastActivityAt = session.lastActivityAt;
    this.#lastAction = nextAction;
    this.#actionCount = session.actionCount;
    this.#recentSteps = nextSteps;
    this.#pushState();
  }

  showAction(action: ShieldVisualAction): void {
    if (!this.#attached || !this.#visible || !this.#ready || this.#mode !== 'agent') return;
    if (this.#view.webContents.isDestroyed()) return;
    const safeAction: ShieldVisualAction = {
      ...action,
      ...(action.label ? { label: redactShieldText(action.label, 48) } : {}),
    };
    const payload = JSON.stringify(safeAction);
    void this.#view.webContents
      .executeJavaScript(`window.__warrenShieldAction?.(${payload});`)
      .then(() => {
        if (!this.#view.webContents.isDestroyed()) this.#view.webContents.invalidate();
      })
      .catch((err) => {
        if (!this.#view.webContents.isDestroyed()) {
          console.warn('[input-shield] push action failed:', err instanceof Error ? err.message : String(err));
        }
      });
  }

  /** 页面发生导航或文档切换时立刻清除上一页遗留的锁定框与光标轨迹，避免悬空僵框。 */
  clearTraces(): void {
    if (!this.#attached || !this.#ready || this.#view.webContents.isDestroyed()) return;
    void this.#view.webContents
      .executeJavaScript('window.__warrenShieldClearTraces?.();')
      .then(() => {
        if (!this.#view.webContents.isDestroyed()) this.#view.webContents.invalidate();
      })
      .catch((err) => {
        if (!this.#view.webContents.isDestroyed()) {
          console.warn('[input-shield] clear traces failed:', err instanceof Error ? err.message : String(err));
        }
      });
  }

  #pushState(): void {
    if (!this.#ready || this.#view.webContents.isDestroyed()) return;
    const payload = JSON.stringify({
      caller: this.#callerLabel,
      mode: this.#mode,
      theme: this.#theme,
      dockAnchor: this.#dockAnchor,
      phase: this.#phase,
      startedAt: this.#startedAt,
      lastActivityAt: this.#lastActivityAt,
      lastAction: this.#lastAction ?? '',
      actionCount: this.#actionCount,
      recentSteps: this.#recentSteps,
      showControlPill: this.#showControlPill,
      attached: this.#attached,
      visible: this.#visible,
    });
    void this.#view.webContents
      .executeJavaScript(`window.__warrenShieldState?.(${payload});`)
      .then(() => {
        if (!this.#view.webContents.isDestroyed()) this.#view.webContents.invalidate();
      })
      .catch((err) => {
        if (!this.#view.webContents.isDestroyed()) {
          console.warn('[input-shield] push state failed:', err instanceof Error ? err.message : String(err));
        }
      });
  }

  attach(_window: Electron.BaseWindow, bounds: { x: number; y: number; width: number; height: number }): void {
    this.#attached = true;
    this.#layers.setSlot('shield', this.#view, { visible: this.#visible, bounds });
    this.#pushState();
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    if (!this.#attached) return;
    this.#layers.setBounds('shield', bounds);
  }

  raise(_window: Electron.BaseWindow): void {
    if (!this.#attached) return;
    this.#layers.restack();
  }

  setVisible(visible: boolean): void {
    if (this.#visible === visible) return;
    this.#visible = visible;
    if (this.#attached) {
      this.#layers.setVisible('shield', visible);
      this.#pushState();
    }
  }

  detach(_window: Electron.BaseWindow): void {
    if (!this.#attached) return;
    this.#attached = false;
    this.#pushState();
    if (this.#layers.slotView('shield') === this.#view) {
      this.#layers.setSlot('shield', undefined);
    }
  }

  destroy(): void {
    if (!this.#view.webContents.isDestroyed()) this.#view.webContents.close();
  }
}
