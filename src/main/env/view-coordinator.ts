import electron, { type BrowserWindow, type Session, type WebContents, type WebContentsView } from 'electron';
import type { X509Certificate } from 'node:crypto';
import path from 'node:path';
import { buildPageContextMenu } from '../browser-context-menu.ts';
import type { BrowserController } from '../browser/controller.ts';
import { getDownloadPath, listDownloads } from '../browser/downloads.ts';
import type { EnvPending } from '../browser/pending.ts';
import { redactUrl } from '../browser/redact.ts';
import { makeEvent } from '../domain/environment.ts';
import { nextViewTransition } from '../environment-view-state.ts';
import type { Store } from '../store.ts';
import { TabManager, newTabUrl, type Tab, type TabListItem } from '../tabs.ts';
import type { BackgroundHostLike } from '../ui/background-host.ts';
import { DevToolsHost, type DevToolsSplitterInput } from '../ui/devtools-host.ts';
import { WindowLayerManager } from '../ui/layer-manager.ts';
import {
  canEnterSpaceSplit,
  resolveShieldBounds,
  resolveSpaceContainer,
  shouldAttachSecondaryOnTabCreate,
  shouldClearPageSecondaryOnStop,
  shouldExitSplitForDevTools,
  shouldSwitchSpaceForDevTools,
} from '../ui/layer-order.ts';
import { isDockedDevToolsMode } from '../../shared/devtools-layout.ts';
import { validateNavigationUrl } from '../../shared/validation.ts';
import { placeWindowOnItsDisplay, shouldEmulateRenderFocus } from '../ui/window-visibility.ts';
import type {
  BrowserShortcut,
  ControlOwner,
  DevToolsDockMode,
  DownloadItemInfo,
  EnvironmentThumbnailItem,
  FindInPageResult,
  NativeMenuItem,
  NavigationAction,
  NavigationState,
  PageKey,
  PluginBusEventType,
  PreviewPurpose,
  PreviewRequest,
  SnapshotRequestOptions,
  SpaceId,
  SpaceLayoutMode,
  SplitViewportRects,
  TabRef,
  VersionedSnapshotResult,
  ViewportPresetId,
  ViewportRect,
} from '../../shared/types.ts';
import { computeSimulatedPageBounds, type SimulatedPageLayout } from '../../shared/viewport-presets.ts';
import type { EnvSessionFactory } from './session-factory.ts';
import { SPACE_IDS, type EnvironmentSpaces, type EnvLifecycle } from './lifecycle.ts';
import type { LeaseCoordinator, TabManagerLike } from './lease-coordinator.ts';
import {
  isSamePageKey,
  matchesExpectedPageKey,
  resolvePreviewTarget,
  type TargetEnvSnapshot,
} from './target-resolver.ts';

/** 双面分屏面板标题栏固定高度（与渲染层 SplitStagePane h-7 = 28px 对齐）。 */
export const SPLIT_PANE_HEADER_HEIGHT = 28;
const CAPTURE_THUMBNAIL_TIMEOUT_MS = 5_000;

/** 为单次异步操作增加超时保护，并在结束时清理定时器避免句柄泄漏。 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function getElectron(): typeof import('electron') | undefined {
  const raw: unknown = electron;
  return typeof raw === 'object' && raw !== null ? (raw as typeof import('electron')) : undefined;
}

type BrowserControllerCtor = (typeof import('../browser/controller.ts'))['BrowserController'];
let browserControllerCtor: BrowserControllerCtor | undefined;
if (getElectron()) {
  void import('../browser/controller.ts')
    .then((mod) => {
      browserControllerCtor = mod.BrowserController;
    })
    .catch((err) => {
      console.warn(
        '[view-coordinator] preload BrowserController failed:',
        err instanceof Error ? err.message : String(err),
      );
    });
}

function createLazyBackgroundHost(): BackgroundHostLike {
  let impl: BackgroundHostLike | undefined;
  let destroyed = false;
  const pending = new Map<WebContentsView, ViewportRect>();
  if (getElectron()) {
    void import('../ui/background-host.ts')
      .then(({ BackgroundHostWindow }) => {
        if (destroyed) return;
        impl = new BackgroundHostWindow();
        for (const [view, bounds] of pending) {
          impl.attach(view, bounds);
        }
        pending.clear();
      })
      .catch((err) => {
        console.warn(
          '[view-coordinator] load BackgroundHostWindow failed:',
          err instanceof Error ? err.message : String(err),
        );
      });
  }
  return {
    attach(view, bounds) {
      if (destroyed) return;
      if (impl) impl.attach(view, bounds);
      else pending.set(view, bounds);
    },
    setSize(view, bounds) {
      if (destroyed) return;
      if (impl) impl.setSize(view, bounds);
      else if (pending.has(view)) pending.set(view, bounds);
    },
    detach(view) {
      pending.delete(view);
      impl?.detach(view);
    },
    has(view) {
      return impl ? impl.has(view) : pending.has(view);
    },
    destroy() {
      destroyed = true;
      pending.clear();
      impl?.destroy();
    },
  };
}

export interface ViewCoordinatorDeps {
  window: BrowserWindow;
  layers?: WindowLayerManager;
  backgroundHost?: BackgroundHostLike;
  store: Pick<Store, 'domainPref' | 'setDomainPref' | 'record' | 'recordUrlHistory'>;
  sessions: Pick<
    EnvSessionFactory,
    | 'attachTabTelemetry'
    | 'detachTabTelemetry'
    | 'lastActivityAt'
    | 'inFlightCount'
    | 'lastNavigationError'
    | 'telemetryWriteStats'
  >;
  getLifecycle: () => Pick<
    EnvLifecycle,
    | 'spacesFor'
    | 'allSpacesEntries'
    | 'spaceManager'
    | 'activeSpaceOf'
    | 'touch'
    | 'rememberRunning'
    | 'rememberTabs'
    | 'onSpaceEmpty'
    | 'maxRunning'
    | 'isTabThrottlingEnabled'
  > &
    Partial<Pick<EnvLifecycle, 'monoNow'>>;
  getLeases: () => Pick<
    LeaseCoordinator,
    | 'syncShield'
    | 'detachShieldOnly'
    | 'repositionShield'
    | 'setShieldVisible'
    | 'isAgentControlling'
    | 'canHumanNavigate'
    | 'assertHumanAgentWritable'
    | 'showVisualAction'
    | 'touchAgentSession'
    | 'rawLease'
    | 'shieldAttached'
  >;
  onChange: () => void;
  onTargetUrl?: (payload: { envId: string; url: string }) => void;
  onFindResult?: (result: FindInPageResult) => void;
  onDevToolsSizeCommitted?: (mode: 'right' | 'bottom', size: number) => void;
  onSpaceLayoutModeChange?: (mode: SpaceLayoutMode) => void;
  emitBusEvent: (type: PluginBusEventType, environmentId: string, payload: Record<string, unknown>) => void;
  /** 可选注入点：供无 Electron 单测直接驱动真实 EnvViewCoordinator 与 DevToolsHost。 */
  createDockView?: () => WebContentsView;
  createSplitterView?: () => WebContentsView;
  createBrowserController?: (
    wc: WebContents,
    ctx: ConstructorParameters<typeof BrowserController>[1],
  ) => BrowserController;
  popupNativeMenu?: (window: BrowserWindow, items: NativeMenuItem[]) => Promise<string | null>;
  captureThumbnailTimeoutMs?: number;
}

/**
 * 视图、标签、窗口与页面交互编排器：
 * 负责 `select` / `selectSpace`、标签创建/切换/关闭/导航、`WindowLayerManager` 槽位编排、
 * `DevToolsHost` 停靠/分割与视口同步、窗口显隐与后台常驻、页内查找/缩放/视口预设/下载/打印/另存为与网页右键原生菜单编排。
 */
export class EnvViewCoordinator {
  #deps: ViewCoordinatorDeps;
  #window: BrowserWindow;
  #layers: WindowLayerManager;
  #backgroundHost: BackgroundHostLike;
  #devtools: DevToolsHost;
  #selected?: string;
  #layoutMode: SpaceLayoutMode = 'single';
  #splitRects?: SplitViewportRects;
  #presets = new Map<string, ViewportPresetId>();
  #defaultViewport: ViewportPresetId = 'auto';
  #reconciling = false;
  #disposeWindowListeners?: () => void;

  constructor(deps: ViewCoordinatorDeps) {
    this.#deps = deps;
    this.#window = deps.window;
    this.#layers = deps.layers ?? new WindowLayerManager(deps.window);
    this.#backgroundHost = deps.backgroundHost ?? createLazyBackgroundHost();
    const el = getElectron();
    const createDockView =
      deps.createDockView ??
      (() => {
        if (!el) throw new Error('WebContentsView unavailable outside Electron runtime');
        return new el.WebContentsView({
          webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
        });
      });
    const createSplitterView =
      deps.createSplitterView ??
      (el
        ? () =>
            new el.WebContentsView({
              webPreferences: {
                preload: path.join(
                  typeof __dirname === 'string' ? __dirname : import.meta.dirname,
                  'splitter-preload.cjs',
                ),
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
                backgroundThrottling: false,
              },
            })
        : undefined);
    this.#devtools = new DevToolsHost(
      this.#layers,
      () => this.#syncAfterDevToolsChange(),
      createDockView,
      () => !this.#window.isDestroyed() && this.#window.isFocused(),
      {
        createSplitterView,
        // 页面槽位尺寸由 ViewCoordinator 结合模拟视口预设统一计算，禁止 DevToolsHost 直接覆盖 page bounds
        managePageBounds: false,
        onLayoutChanged: () => {
          if (this.#selected) this.#syncSplitBounds(this.#selected, { syncEmulation: false });
        },
        onSizeCommitted: (mode, size) => {
          if (this.#selected) this.#syncSplitBounds(this.#selected);
          this.#deps.onDevToolsSizeCommitted?.(mode, size);
        },
      },
    );
    const onSplitterMessage = (event: Electron.IpcMainEvent, raw: unknown) => {
      const splitterWc = this.#devtools.splitterWebContents();
      if (!splitterWc || event.sender !== splitterWc) return;
      const parsed = parseSplitterInput(raw);
      if (parsed) this.#devtools.handleSplitterInput(parsed);
    };
    const onWindowBlur = () => {
      this.#devtools.cancelDrag();
    };
    const onWindowFocus = () => {
      this.#clearDisplayedEmulatedFocus();
    };
    const onWindowHide = () => {
      this.#syncHiddenFocus();
    };
    el?.ipcMain?.on('devtools:splitter', onSplitterMessage);
    this.#window.on?.('blur', onWindowBlur);
    this.#window.on?.('focus', onWindowFocus);
    this.#window.on?.('hide', onWindowHide);
    this.#disposeWindowListeners = () => {
      el?.ipcMain?.removeListener('devtools:splitter', onSplitterMessage);
      this.#window.removeListener?.('blur', onWindowBlur);
      this.#window.removeListener?.('focus', onWindowFocus);
      this.#window.removeListener?.('hide', onWindowHide);
    };
  }

  get layers(): WindowLayerManager {
    return this.#layers;
  }

  hasBackgroundHost(): boolean {
    return Boolean(this.#backgroundHost);
  }

  get selected(): string | undefined {
    return this.#selected;
  }

  get spaceLayoutMode(): SpaceLayoutMode {
    return this.#layoutMode;
  }

  isSpaceSplit(id?: string): boolean {
    return this.#layoutMode === 'split' && Boolean(this.#selected && (!id || this.#selected === id));
  }

  shieldBounds(id: string): ViewportRect {
    const splitActive = this.isSpaceSplit(id);
    return resolveShieldBounds({
      splitActive,
      singleBounds: this.pageBounds(),
      splitRects: splitActive ? (this.#splitRects ?? this.#defaultSplitRects()) : undefined,
    });
  }

  get viewVisible(): boolean {
    return this.#layers.viewVisible();
  }

  get viewport(): ViewportRect {
    return this.#layers.viewport();
  }

  #splitPageContainer(): ViewportRect {
    if (!this.#layers.isViewportReady()) {
      const [winW, winH] = this.#window.isDestroyed() ? [1440, 920] : this.#window.getContentSize();
      const x = Math.min(318, Math.max(0, Math.floor(winW * 0.25)));
      const y = Math.min(128, Math.max(0, Math.floor(winH * 0.15)));
      return {
        x,
        y,
        width: Math.max(200, winW - x - 6),
        height: Math.max(160, winH - y - 6),
      };
    }
    return this.#devtools.computeSplitBounds().page;
  }

  #spaceContainer(id: string, space: SpaceId): ViewportRect {
    const splitActive = this.isSpaceSplit(id);
    return resolveSpaceContainer({
      splitActive,
      space,
      singleContainer: this.#splitPageContainer(),
      splitRects: splitActive ? (this.#splitRects ?? this.#defaultSplitRects()) : undefined,
    });
  }

  #layoutForContainer(id: string, space: SpaceId, container: ViewportRect): SimulatedPageLayout {
    const preset = this.getViewportPreset(id, space).preset;
    return computeSimulatedPageBounds(container, preset);
  }

  #layoutFor(id: string, space?: SpaceId): SimulatedPageLayout {
    const targetSpace = space ?? this.#deps.getLifecycle().activeSpaceOf(id);
    return this.#layoutForContainer(id, targetSpace, this.#spaceContainer(id, targetSpace));
  }

  #syncControllerViewport(id: string, space: SpaceId, layout: SimulatedPageLayout): void {
    const controller = this.#deps.getLifecycle().spaceManager(id, space)?.peekController();
    if (controller) {
      void controller.setViewportPreset(layout.preset, layout.scale).catch((err) => {
        console.warn(
          '[view-coordinator] syncControllerViewport failed:',
          err instanceof Error ? err.message : String(err),
        );
      });
    }
  }

  #setLayoutMode(next: SpaceLayoutMode): void {
    if (this.#layoutMode === next) return;
    this.#layoutMode = next;
    this.#deps.onSpaceLayoutModeChange?.(next);
  }

  pageBounds(): ViewportRect {
    if (this.#selected) return this.#layoutFor(this.#selected).bounds;
    return this.#splitPageContainer();
  }

  clearSelectedIf(id: string): void {
    this.#detachBothSpaces(id);
    if (this.#selected === id) {
      this.#deps.onTargetUrl?.({ envId: id, url: '' });
      this.#selected = undefined;
      this.#setLayoutMode('single');
    }
  }

  /** 环境停止/休眠/删除时彻底摘除双 Space 并清空 `'pageSecondary'`，避免幽灵原生视图残留。 */
  onEnvironmentStopped(id: string): void {
    this.#detachBothSpaces(id);
    if (this.#selected === id) {
      this.#deps.onTargetUrl?.({ envId: id, url: '' });
      this.#setLayoutMode('single');
    }
  }

  /** 为指定环境与 Space 构建 `TabManager`，接入遥测、总线事件、缩放到位与右键菜单。 */
  createSpaceManager(
    id: string,
    space: SpaceId,
    ses: Session,
    trustedCa: X509Certificate | (() => X509Certificate | undefined) | undefined,
    pending: EnvPending,
  ): TabManager {
    return new TabManager({
      envId: id,
      space,
      window: this.#window,
      layers: this.#layers,
      backgroundHost: this.#backgroundHost,
      getViewport: () => this.#layoutFor(id, space).bounds,
      isViewportReady: () => this.#layers.isViewportReady(),
      session: ses,
      trustedCa,
      throttleBackgroundTabs: this.#deps.getLifecycle().isTabThrottlingEnabled?.() ?? true,
      now: () => this.#deps.getLifecycle().monoNow?.() ?? performance.now(),
      onChanged: () => {
        this.#deps.onChange();
        this.#deps.getLifecycle().rememberTabs(id);
      },
      onViewChanged: () => {
        if (this.#selected !== id) return;
        if (this.#layoutMode === 'split' || this.#deps.getLifecycle().activeSpaceOf(id) === space) {
          const { exitedSplit } = this.#reconcileDisplay(id);
          if (exitedSplit) this.#deps.onChange();
        }
      },
      onEmpty: () => this.#deps.getLifecycle().onSpaceEmpty(id, space),
      onEvent: (type, message) => {
        this.#deps.store.record(makeEvent(type, message, 'system', id));
        this.#deps.onChange();
      },
      onPopup: (tabId, url) => {
        const index =
          (this.#deps
            .getLifecycle()
            .spaceManager(id, space)
            ?.list()
            .findIndex((tab) => tab.id === tabId) ?? -1) + 1;
        pending.notePopup({ tabId, index, url, at: new Date().toISOString() });
        this.#deps.emitBusEvent('tab.created', id, { tabId, space, url: redactUrl(url) });
      },
      onUrlVisited: (url) => this.#deps.store.recordUrlHistory(url),
      onOriginZoomNeeded: (tab, url) => this.applyOriginZoom(id, tab, url),
      onTargetUrl: (url) => {
        if (this.#selected === id && this.#deps.getLifecycle().activeSpaceOf(id) === space) {
          this.#deps.onTargetUrl?.({ envId: id, url });
        }
      },
      onFoundInPage: (result) => {
        this.#deps.onFindResult?.({
          envId: id,
          requestId: result.requestId,
          activeMatchOrdinal: result.activeMatchOrdinal,
          matches: result.matches,
          finalUpdate: result.finalUpdate,
        });
      },
      onContextMenu: (tab, params) => {
        void this.handlePageContextMenu(id, space, tab, params);
      },
      createController: (tabId, wc) => {
        try {
          this.#deps.sessions.attachTabTelemetry(id, tabId, wc);
        } catch (err) {
          // 遥测挂不上不能影响环境启动
          console.warn(
            '[view-coordinator] attachTabTelemetry failed:',
            err instanceof Error ? err.message : String(err),
          );
        }
        wc.on('did-navigate', (_event, url) => {
          this.#deps.emitBusEvent('nav.committed', id, { tabId, space, url: redactUrl(url) });
        });
        wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
          if (isMainFrame) {
            this.#deps.emitBusEvent('nav.committed', id, { tabId, space, url: redactUrl(url) });
          }
        });
        const controllerCtx = {
          envId: id,
          tabId,
          tabIndex: () =>
            this.#deps
              .getLifecycle()
              .spaceManager(id, space)
              ?.list()
              .findIndex((tab) => tab.id === tabId) ?? -1,
          pending: pending.sinkFor(wc),
          lastActivityAt: () => this.#deps.sessions.lastActivityAt(tabId),
          inFlightCount: () => this.#deps.sessions.inFlightCount(tabId),
          lastNavigationError: () => this.#deps.sessions.lastNavigationError(tabId),
          downloadById: (downloadId: string) => pending.downloadById(downloadId),
          record: (type: string, message: string) => {
            this.#deps.store.record(makeEvent(type, message, 'agent', id));
          },
          onVisualAction: (action: Parameters<LeaseCoordinator['showVisualAction']>[1]) => {
            if (space === 'agent') this.#deps.getLeases().showVisualAction(id, action);
          },
          onEditDirty: () => {
            this.#deps.getLifecycle().spaceManager(id, space)?.markEdited(tabId);
          },
        };
        let controller: BrowserController;
        if (this.#deps.createBrowserController) {
          controller = this.#deps.createBrowserController(wc, controllerCtx);
        } else {
          if (!browserControllerCtor) {
            throw new Error('BrowserController is not loaded in current runtime');
          }
          controller = new browserControllerCtor(wc, controllerCtx);
        }
        controller.attach();
        return controller;
      },
      onTabDestroyed: (tabId) => {
        this.#deps.sessions.detachTabTelemetry(tabId);
        this.#devtools.closeForTab(tabId);
      },
    });
  }

  // ── 标签与导航 ─────────────────────────────────────────────────────

  controllerFor(id: string, ref?: TabRef, space: SpaceId = 'agent'): BrowserController {
    this.#deps.getLifecycle().touch(id);
    if (space === 'agent') this.#deps.getLeases().touchAgentSession?.(id);
    const tabs = this.#deps.getLifecycle().spaceManager(id, space);
    if (!tabs) {
      throw Object.assign(new Error(`environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
    }
    if (space === 'agent' && !tabs.active()) {
      const visibleUrl = this.#deps.getLifecycle().spaceManager(id, 'person')?.active()?.state.url;
      tabs.create({ url: visibleUrl || newTabUrl(id) });
      if (
        shouldAttachSecondaryOnTabCreate({
          envId: id,
          selectedEnvId: this.#selected,
          layoutMode: this.#layoutMode,
          space,
        })
      ) {
        this.#reconcileDisplay(id);
      }
    }
    const controller = tabs.controllerFor(ref);
    if (!controller) {
      if (ref !== undefined) {
        throw Object.assign(
          new Error(
            `固定或指定的标签 ${String(ref)} 已关闭或不存在（请运行 warren tab list ${id} 重新选择，绝不静默切换其他标签）`,
          ),
          { code: 'TAB_GONE' },
        );
      }
      throw Object.assign(new Error(`tab not found: ${String(ref ?? 'active')}`), { code: 'TAB_NOT_FOUND' });
    }
    return controller;
  }

  tabsOf(id: string, space?: SpaceId): TabListItem[] {
    return this.#deps.getLifecycle().spaceManager(id, space)?.list() ?? [];
  }

  newTab(
    id: string,
    url?: string,
    options: { activate?: boolean; openedBy?: 'human' | 'agent' | 'popup' } = {},
    space: SpaceId = this.#deps.getLifecycle().activeSpaceOf(id),
  ): TabListItem {
    const tabs = this.#requireTabs(id, space);
    const target =
      url === undefined ? newTabUrl(id) : url === '' ? '' : validateNavigationUrl(url, { allowViewSource: true });
    const tab = tabs.create({
      url: target,
      activate: options.activate ?? true,
      openedBy: options.openedBy ?? (space === 'agent' ? 'agent' : 'human'),
    });
    this.#deps.store.record(makeEvent('tab.created', `${id} 新建标签：${target}`, 'human', id));
    this.#deps.emitBusEvent('tab.created', id, { tabId: tab.id, space, url: redactUrl(target) });
    this.#afterTabChange(id);
    return tabs.item(tab.id);
  }

  muteTab(id: string, space: SpaceId, ref: TabRef, muted: boolean): TabListItem {
    const tab = this.#requireTabs(id, space).setMuted(ref, muted);
    if (!tab) throw Object.assign(new Error(`tab not found: ${String(ref)}`), { code: 'TAB_NOT_FOUND' });
    this.#deps.store.record(makeEvent('tab.muted', `${id} 标签 ${ref} ${muted ? '静音' : '取消静音'}`, 'human', id));
    this.#afterTabChange(id);
    return tab;
  }

  sleepTab(id: string, space: SpaceId, ref: TabRef): boolean {
    const slept = this.#requireTabs(id, space).sleep(ref);
    if (slept) {
      this.#deps.store.record(makeEvent('tab.slept', `${id} 标签 ${ref} 进入休眠释放内存`, 'human', id));
      this.#afterTabChange(id);
    }
    return slept;
  }

  reorderTab(id: string, space: SpaceId, from: number, to: number): TabListItem[] {
    const tabs = this.#requireTabs(id, space);
    if (!tabs.reorder(from, to)) {
      throw Object.assign(new Error(`tab index out of range: ${from} → ${to}`), { code: 'BAD_REQUEST' });
    }
    this.#deps.store.record(makeEvent('tab.reordered', `${id} 标签 ${from + 1} → ${to + 1}`, 'human', id));
    this.#afterTabChange(id);
    return tabs.list();
  }

  closeTabs(id: string, space: SpaceId, ref: TabRef, mode: 'others' | 'right'): void {
    this.#requireTabs(id, space).closeMany(ref, mode);
    this.#afterTabChange(id);
  }

  closeAgentTabs(id: string, space: SpaceId): number {
    const closed = this.#requireTabs(id, space).closeAgentOpened();
    if (closed > 0) this.#afterTabChange(id);
    return closed;
  }

  reopenTab(id: string, space: SpaceId = this.#deps.getLifecycle().activeSpaceOf(id)): TabListItem {
    const tabs = this.#requireTabs(id, space);
    const tab = tabs.reopen();
    if (!tab) throw Object.assign(new Error('没有可重新打开的标签'), { code: 'TAB_NOT_FOUND' });
    this.#deps.store.record(makeEvent('tab.reopened', `${id} 重新打开标签`, 'human', id));
    this.#afterTabChange(id);
    return tabs.item(tab.id);
  }

  selectTab(id: string, space: SpaceId, ref: TabRef): TabListItem {
    const tabs = this.#requireTabs(id, space);
    const tab = tabs.select(ref);
    if (!tab) throw Object.assign(new Error(`tab not found: ${String(ref)}`), { code: 'TAB_NOT_FOUND' });
    this.#deps.store.record(
      makeEvent(
        'tab.selected',
        `${id} 切到标签 ${tabs.list().findIndex((item) => item.id === tab.id) + 1}`,
        'human',
        id,
      ),
    );
    this.#afterTabChange(id);
    const item = tabs.item(tab.id);
    this.#deps.emitBusEvent('tab.activated', id, {
      tabId: tab.id,
      space,
      url: redactUrl(item.url),
      title: item.title,
    });
    return item;
  }

  closeTab(id: string, space: SpaceId, ref: TabRef): void {
    const tabs = this.#requireTabs(id, space);
    if (!tabs.close(ref)) throw Object.assign(new Error(`tab not found: ${String(ref)}`), { code: 'TAB_NOT_FOUND' });
    this.#afterTabChange(id);
  }

  navState(id: string, space: SpaceId = this.#deps.getLifecycle().activeSpaceOf(id)): NavigationState | undefined {
    const tabs = this.#deps.getLifecycle().spaceManager(id, space);
    if (!tabs) return undefined;
    const controller = tabs.peekController();
    if (controller) return controller.navigationState();
    const state = tabs.activeState();
    if (!state) return undefined;
    return {
      url: state.url,
      canGoBack: false,
      canGoForward: false,
      loading: false,
    };
  }

  humanNavigate(
    id: string,
    action: NavigationAction,
    space: SpaceId = this.#deps.getLifecycle().activeSpaceOf(id),
  ): NavigationState {
    if (space === 'agent') this.#deps.getLeases().assertHumanAgentWritable(id);
    const controller = this.controllerFor(id, undefined, space);
    if (action.kind === 'back') controller.goBack();
    else if (action.kind === 'forward') controller.goForward();
    else if (action.kind === 'goto') void controller.navigate(action.url);
    else if (action.kind === 'hardReload') void controller.hardReload();
    else void controller.reload();
    const detail = action.kind === 'goto' ? `goto ${action.url}` : action.kind;
    this.#deps.store.record(makeEvent('browser.navigated', `human ${detail} on ${id}`, 'human', id));
    return controller.navigationState();
  }

  // ── 视图切换、窗口与 DevTools ──────────────────────────────────────

  /** 只切「当前显示哪个 Space」，不等于获取控制权；双面态下切换单空间会自动退出双面并清理 `'pageSecondary'`。 */
  selectSpace(id: string, space: SpaceId): void {
    const spaces = this.#deps.getLifecycle().spacesFor(id);
    if (!spaces) {
      throw Object.assign(new Error(`environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
    }
    if (!SPACE_IDS.includes(space)) {
      throw Object.assign(new Error(`unknown space ${String(space)}`), { code: 'BAD_REQUEST' });
    }
    const exitingSplit = this.#selected === id && this.#layoutMode === 'split';
    if (spaces.active === space && !exitingSplit) return;
    this.#deps.getLifecycle().touch(id);
    const prevSpace = spaces.active;
    if (this.#selected === id) {
      if (exitingSplit) {
        this.#detachBothSpaces(id);
        this.#deps.getLeases().detachShieldOnly(id);
        this.#setLayoutMode('single');
      } else {
        spaces[prevSpace].detach();
      }
    }
    spaces.active = space;
    if (this.#selected === id) {
      this.#deps.onTargetUrl?.({ envId: id, url: '' });
      this.#reconcileDisplay(id, { exitedSplit: exitingSplit });
    }
    this.#deps.emitBusEvent('space.switched', id, {
      space,
      activeTabId: spaces[space].activeId ?? '',
      url: redactUrl(spaces[space].activeState()?.url ?? ''),
    });
    this.#deps.onChange();
  }

  /** 切换单面 / 双面同屏原生视图布局；无选中运行环境或存在停靠 DevTools 时绝不进入或预置 split。 */
  setSpaceLayoutMode(mode: SpaceLayoutMode): { mode: SpaceLayoutMode } {
    const next: SpaceLayoutMode = mode === 'split' ? 'split' : 'single';
    const selectedId = this.#selected;
    const spaces = selectedId ? this.#deps.getLifecycle().spacesFor(selectedId) : undefined;
    const devToolsState = this.#devtools.state();
    const splitActiveTabIds = spaces
      ? [spaces.person.activeId, spaces.agent.activeId].filter((tabId): tabId is string => Boolean(tabId))
      : [];
    const devToolsDocked =
      Boolean(devToolsState.open && isDockedDevToolsMode(devToolsState.dock)) ||
      this.#devtools.hasDockedOpenForTabs(splitActiveTabIds);

    const resolvedNext: SpaceLayoutMode =
      next === 'split' &&
      !canEnterSpaceSplit({
        selectedEnvId: selectedId,
        hasSpaces: Boolean(spaces),
        devToolsDocked,
      })
        ? 'single'
        : next;

    if (this.#layoutMode === resolvedNext) return { mode: this.#layoutMode };

    const exitedSplit = this.#layoutMode === 'split' && resolvedNext === 'single';
    if (selectedId) {
      this.#detachBothSpaces(selectedId);
      this.#deps.getLeases().detachShieldOnly(selectedId);
    } else if (this.#layers.slotView('pageSecondary') !== undefined) {
      this.#layers.setSlot('pageSecondary', undefined);
    }
    this.#setLayoutMode(resolvedNext);
    if (selectedId) {
      this.#reconcileDisplay(selectedId, { exitedSplit });
    }
    this.#deps.onChange();
    return { mode: this.#layoutMode };
  }

  /** 更新双面同屏左右槽位矩形，同步维护基线视口一致性，并仅将 InputShield 定位在右侧 Agent 槽位。 */
  setSplitViewport(rects: SplitViewportRects): void {
    if (!rects || !isValidRect(rects.primary) || !isValidRect(rects.secondary)) return;
    this.#splitRects = {
      primary: { ...rects.primary },
      secondary: { ...rects.secondary },
    };
    if (this.#layoutMode === 'split' || !this.#layers.isViewportReady()) {
      const baseline = this.#baselineViewportFromSplit(this.#splitRects);
      this.#layers.setViewport(baseline);
      this.#devtools.setViewport(baseline);
      for (const [envId, spaces] of this.#deps.getLifecycle().allSpacesEntries()) {
        if (envId === this.#selected && this.#layoutMode === 'split') continue;
        for (const space of SPACE_IDS) {
          const layout = this.#layoutForContainer(envId, space, baseline);
          spaces[space].setViewport(layout.bounds);
        }
      }
    }
    if (this.#layoutMode !== 'split' || !this.#selected) return;
    this.#syncSplitBounds(this.#selected, { syncVisibility: true });
  }

  /** 带目标代际双校验的只读快照采集：严禁唤醒休眠标签、自动新建标签或刷新闲置活跃态。 */
  async snapshotTarget(id: string, space: SpaceId, options?: SnapshotRequestOptions): Promise<VersionedSnapshotResult> {
    const tabs = this.#deps.getLifecycle().spaceManager(id, space);
    if (!tabs) {
      throw Object.assign(new Error(`ENV_NOT_RUNNING: environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
    }
    const expected = options?.expectedKey;
    if (
      (expected?.envId !== undefined && expected.envId !== id) ||
      (expected?.spaceId !== undefined && expected.spaceId !== space)
    ) {
      throw targetChangedError();
    }

    const readState = (manager: TabManager, tabId: string): TabListItem | undefined =>
      typeof manager.stateFor === 'function'
        ? manager.stateFor(tabId)
        : manager.list().find((item) => item.id === tabId);
    const peekControllerById = (manager: TabManager, tabId: string): BrowserController | undefined => {
      if (typeof manager.peekControllerFor === 'function') return manager.peekControllerFor(tabId);
      const peekedTab = typeof manager.peekTab === 'function' ? manager.peekTab(tabId) : undefined;
      if (peekedTab && 'controller' in peekedTab) {
        return (peekedTab as { controller?: BrowserController }).controller;
      }
      return manager.activeId === tabId ? manager.peekController() : undefined;
    };

    const targetTabId = expected?.tabId !== undefined ? tabs.resolveRef(expected.tabId) : (tabs.activeId ?? undefined);
    if (!targetTabId) {
      if (expected?.tabId !== undefined) throw targetChangedError();
      throw Object.assign(new Error(`TAB_NOT_ACTIVE: ${space === 'agent' ? 'Agent 空间' : '当前空间'}暂无活动标签`), {
        code: 'TAB_NOT_ACTIVE',
      });
    }

    const beforeState = readState(tabs, targetTabId);
    if (!beforeState) {
      if (expected?.tabId !== undefined) throw targetChangedError();
      throw Object.assign(new Error(`TAB_NOT_ACTIVE: ${space === 'agent' ? 'Agent 空间' : '当前空间'}暂无活动标签`), {
        code: 'TAB_NOT_ACTIVE',
      });
    }
    const beforeVersion = beforeState.documentVersion ?? 1;
    const beforeKey: PageKey = {
      envId: id,
      spaceId: space,
      tabId: targetTabId,
      documentVersion: beforeVersion,
    };
    if (!matchesExpectedPageKey(beforeKey, expected)) {
      throw targetChangedError();
    }
    if (beforeState.sleeping) {
      throw Object.assign(new Error(`TAB_SLEEPING: 目标标签 ${targetTabId} 当前处于休眠状态，请先唤醒后再读取快照`), {
        code: 'TAB_SLEEPING',
      });
    }
    const controller = peekControllerById(tabs, targetTabId);
    if (!controller) {
      throw Object.assign(new Error(`TAB_NOT_ACTIVE: 目标标签 ${targetTabId} 尚未就绪或不可用`), {
        code: 'TAB_NOT_ACTIVE',
      });
    }

    const url = controller.currentUrl();
    const title = await controller.title();
    const nodes = await controller.snapshot();

    const afterTabs = this.#deps.getLifecycle().spaceManager(id, space);
    if (!afterTabs) throw targetChangedError();
    const afterState = readState(afterTabs, targetTabId);
    if (!afterState || afterState.sleeping) throw targetChangedError();
    if (expected?.tabId === undefined && afterTabs.activeId !== targetTabId) {
      throw targetChangedError();
    }
    const afterVersion = afterState.documentVersion ?? 1;
    if (afterVersion !== beforeVersion || controller.currentUrl() !== url) {
      throw targetChangedError();
    }

    const actualKey: PageKey = {
      envId: id,
      spaceId: space,
      tabId: targetTabId,
      documentVersion: afterVersion,
    };
    return {
      url,
      title,
      nodes,
      actualKey,
      capturedAt: new Date().toISOString(),
      ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
    };
  }

  /** 对指定标签直接执行刷新（校验存在性、文档代际与 Agent Space 控制权门控，绝不切换当前激活标签）。 */
  async reloadTab(
    id: string,
    space: SpaceId,
    ref: TabRef,
    options?: { hard?: boolean; expectedDocumentVersion?: number },
  ): Promise<TabListItem> {
    if (space === 'agent') this.#deps.getLeases().assertHumanAgentWritable(id);
    const tabs = this.#requireTabs(id, space);
    const item = tabs.reload(ref, {
      hard: options?.hard,
      expectedDocumentVersion: options?.expectedDocumentVersion,
    });
    this.#deps.store.record(
      makeEvent(
        'browser.navigated',
        `human ${options?.hard ? 'hardReload' : 'reload'} tab ${item.id} on ${id}`,
        'human',
        id,
      ),
    );
    this.#deps.onChange();
    return item;
  }

  /** 按需抓拍运行中环境缩略图（兼容旧 string[] 与新 PreviewRequest[]；严格按意图解析，零唤醒、零跨空间回退）。 */
  async captureThumbnails(requests?: ReadonlyArray<string | PreviewRequest>): Promise<EnvironmentThumbnailItem[]> {
    const lifecycle = this.#deps.getLifecycle();
    const entries = lifecycle.allSpacesEntries();
    const entryMap = new Map(entries);
    const normalized: PreviewRequest[] = [];
    const seen = new Set<string>();

    if (Array.isArray(requests)) {
      for (const raw of requests) {
        const req: PreviewRequest =
          typeof raw === 'string'
            ? { envId: raw, purpose: 'workspace-current' }
            : { ...raw, purpose: raw.purpose ?? 'workspace-current' };
        const dedupeKey =
          typeof raw === 'string'
            ? req.envId
            : `${req.envId}|${req.purpose}|${req.expectedSpace ?? ''}|${req.expectedKey?.tabId ?? ''}|${req.expectedKey?.documentVersion ?? ''}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        normalized.push(req);
      }
    } else {
      for (const [envId] of entries) {
        normalized.push({ envId, purpose: 'workspace-current' });
      }
    }
    if (normalized.length === 0) return [];

    const results: EnvironmentThumbnailItem[] = [];
    let cursor = 0;
    const concurrency = Math.min(3, normalized.length);

    const worker = async (): Promise<void> => {
      while (cursor < normalized.length) {
        const index = cursor;
        cursor += 1;
        const req = normalized[index]!;
        const purpose: PreviewPurpose = req.purpose ?? 'workspace-current';
        const spaces = entryMap.get(req.envId);
        if (!spaces) {
          if (Array.isArray(requests)) {
            results[index] = {
              envId: req.envId,
              space: purpose === 'agent-task' ? 'agent' : (req.expectedSpace ?? 'person'),
              capturedAt: Date.now(),
              error: 'environment not running',
              purpose,
              targetAbsentReason: 'env-stopped',
            };
          }
          continue;
        }
        const beforeTarget = resolvePreviewTarget(this.#targetEnvSnapshot(req.envId, spaces), purpose, {
          expectedSpace: req.expectedSpace,
          expectedKey: req.expectedKey,
        });
        if (beforeTarget.status === 'absent') {
          results[index] = {
            envId: req.envId,
            space: beforeTarget.spaceId ?? (purpose === 'agent-task' ? 'agent' : 'person'),
            capturedAt: Date.now(),
            purpose,
            targetAbsentReason: beforeTarget.reason,
            error: beforeTarget.reason,
          };
          continue;
        }
        const space = beforeTarget.key.spaceId;
        if (req.expectedKey && !matchesExpectedPageKey(beforeTarget.key, req.expectedKey)) {
          results[index] = {
            envId: req.envId,
            space,
            tabId: beforeTarget.key.tabId,
            documentVersion: beforeTarget.key.documentVersion,
            actualKey: beforeTarget.key,
            capturedAt: Date.now(),
            purpose,
            error: 'TARGET_CHANGED',
          };
          continue;
        }
        const mgr = spaces[space];
        const tab =
          typeof mgr.peekTab === 'function'
            ? mgr.peekTab(beforeTarget.key.tabId)
            : mgr.activeId === beforeTarget.key.tabId
              ? mgr.peekActive()
              : undefined;
        const wc = tab?.webContents;
        if (!wc || wc.isDestroyed()) {
          results[index] = {
            envId: req.envId,
            space,
            tabId: beforeTarget.key.tabId,
            documentVersion: beforeTarget.key.documentVersion,
            actualKey: beforeTarget.key,
            capturedAt: Date.now(),
            purpose,
            targetAbsentReason: 'target-destroyed',
            error: 'no active webContents',
          };
          continue;
        }
        try {
          const timeoutMs = this.#deps.captureThumbnailTimeoutMs ?? CAPTURE_THUMBNAIL_TIMEOUT_MS;
          const image = await withTimeout(
            wc.capturePage(undefined, { stayHidden: true }),
            timeoutMs,
            'capture timeout',
          );
          const afterSpaces = this.#deps.getLifecycle().spacesFor(req.envId);
          const afterTarget = resolvePreviewTarget(this.#targetEnvSnapshot(req.envId, afterSpaces), purpose, {
            expectedSpace: req.expectedSpace,
            expectedKey: req.expectedKey,
          });
          if (afterTarget.status !== 'present' || !isSamePageKey(beforeTarget.key, afterTarget.key)) {
            results[index] = {
              envId: req.envId,
              space,
              tabId: beforeTarget.key.tabId,
              documentVersion: beforeTarget.key.documentVersion,
              actualKey: afterTarget.status === 'present' ? afterTarget.key : beforeTarget.key,
              capturedAt: Date.now(),
              purpose,
              error: 'TARGET_CHANGED',
            };
            continue;
          }
          if (image.isEmpty()) {
            results[index] = {
              envId: req.envId,
              space,
              tabId: beforeTarget.key.tabId,
              documentVersion: beforeTarget.key.documentVersion,
              actualKey: beforeTarget.key,
              title: afterTarget.title || wc.getTitle(),
              url: afterTarget.url || wc.getURL(),
              capturedAt: Date.now(),
              purpose,
              error: 'empty capture',
            };
            continue;
          }
          const size = image.getSize();
          const resized = size.width > 480 ? image.resize({ width: 480 }) : image;
          results[index] = {
            envId: req.envId,
            space,
            dataUrl: resized.toDataURL(),
            capturedAt: Date.now(),
            tabId: beforeTarget.key.tabId,
            documentVersion: beforeTarget.key.documentVersion,
            actualKey: beforeTarget.key,
            title: afterTarget.title || wc.getTitle(),
            url: afterTarget.url || wc.getURL(),
            purpose,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn('[view-coordinator] captureThumbnail failed', req.envId, message);
          results[index] = {
            envId: req.envId,
            space,
            tabId: beforeTarget.key.tabId,
            documentVersion: beforeTarget.key.documentVersion,
            actualKey: beforeTarget.key,
            capturedAt: Date.now(),
            purpose,
            error: message,
          };
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return results.filter(Boolean);
  }

  #targetEnvSnapshot(envId: string, spaces: EnvironmentSpaces | undefined): TargetEnvSnapshot {
    if (!spaces) {
      return { envId, status: 'stopped', activeSpaceId: 'person', spaces: [] };
    }
    return {
      envId,
      status: 'running',
      activeSpaceId: spaces.active,
      spaces: SPACE_IDS.map((spaceId) => {
        const manager = spaces[spaceId];
        return {
          id: spaceId,
          label: spaceId === 'agent' ? 'Agent 空间' : '我的空间',
          owner: spaceId === 'agent' && this.#deps.getLeases().isAgentControlling(envId) ? 'agent' : 'none',
          tabs: manager.list(),
          activeTabId: manager.activeId,
        };
      }),
    };
  }

  /** 选中不等于获得写权限：只负责把该环境的当前标签放进右侧区域。 */
  select(id: string, space?: SpaceId): void {
    const spaces = this.#deps.getLifecycle().spacesFor(id);
    if (spaces && space && SPACE_IDS.includes(space) && spaces.active !== space) {
      if (this.#selected === id) {
        this.#detachBothSpaces(id);
      }
      spaces.active = space;
    }
    const target = spaces?.[spaces.active];
    const { detachCurrent, attachTarget } = nextViewTransition({
      currentSelected: this.#selected,
      targetId: id,
      targetHasView: Boolean(target),
    });
    if (detachCurrent) {
      if (this.#selected) this.#deps.onTargetUrl?.({ envId: this.#selected, url: '' });
      this.#detachSelected();
    }
    this.#selected = id;
    this.#deps.getLifecycle().touch(id);
    this.#deps.getLifecycle().rememberRunning();

    if (!attachTarget || !target || !spaces) {
      this.#reconcileDisplay(id);
      this.#deps.onChange();
      return;
    }

    this.#reconcileDisplay(id, { detachFirst: this.#layoutMode === 'split' });
    this.#deps.onChange();
  }

  setViewport(viewport: ViewportRect): void {
    if (viewport.width <= 0 || viewport.height <= 0) return;
    if (this.#layoutMode !== 'split') {
      this.#splitRects = undefined;
    }
    this.#layers.setViewport(viewport);
    this.#devtools.setViewport(viewport);
    const split = this.#devtools.computeSplitBounds();
    // 同步全部运行中环境的双 Space 视口，确保后台/非激活 Space attachBelow 绝不回退到 0,0,800,600
    for (const [envId, spaces] of this.#deps.getLifecycle().allSpacesEntries()) {
      if (envId === this.#selected && this.#layoutMode === 'split') continue;
      for (const space of SPACE_IDS) {
        const layout = this.#layoutForContainer(envId, space, split.page);
        spaces[space].setViewport(layout.bounds);
      }
    }
    if (this.#selected) {
      this.#syncSplitBounds(this.#selected, { syncVisibility: true });
    }
    this.#devtools.syncVisibility();
  }

  setViewVisible(visible: boolean): void {
    this.#layers.setViewVisible(visible);
    if (this.#selected) {
      if (this.#layoutMode === 'split') {
        const spaces = this.#deps.getLifecycle().spacesFor(this.#selected);
        if (spaces) {
          for (const space of SPACE_IDS) {
            spaces[space].setViewVisible(visible);
          }
        }
      } else {
        this.#deps.getLifecycle().spaceManager(this.#selected)?.setViewVisible(visible);
      }
      this.#deps.getLeases().setShieldVisible(this.#selected, visible);
    }
    this.#devtools.syncVisibility();
  }

  reapplySplitBounds(id: string, options: { syncEmulation?: boolean } = {}): void {
    this.#syncSplitBounds(id, options);
  }

  closeEnvDevTools(spaces: EnvironmentSpaces): void {
    for (const space of SPACE_IDS) {
      for (const tab of spaces[space].list()) {
        this.#devtools.closeForTab(tab.id);
      }
    }
  }

  destroyAllDevTools(): void {
    this.#disposeWindowListeners?.();
    this.#disposeWindowListeners = undefined;
    this.#devtools.destroyAll();
    this.#backgroundHost.destroy();
  }

  openDevTools(id: string, space: SpaceId = 'agent', dock?: DevToolsDockMode): void {
    const target = this.#prepareDevToolsTarget(id, space, '打开开发者工具', dock);
    if (!target) return;
    this.#devtools.openForTab(target.tab.id, target.wc, dock);
    this.reapplySplitBounds(id);
  }

  closeDevTools(id: string, space: SpaceId = 'agent'): void {
    const spaces = this.#deps.getLifecycle().spacesFor(id);
    if (!spaces) return;
    const primaryTab = spaces[space]?.peekActive();
    if (primaryTab && (!this.isSpaceSplit(id) || this.#devtools.isOpen(primaryTab.id))) {
      this.#devtools.closeForTab(primaryTab.id);
      this.reapplySplitBounds(id);
      return;
    }
    if (this.isSpaceSplit(id)) {
      const otherSpace: SpaceId = space === 'agent' ? 'person' : 'agent';
      const otherTab = spaces[otherSpace]?.peekActive();
      if (otherTab && this.#devtools.isOpen(otherTab.id)) {
        this.#devtools.closeForTab(otherTab.id);
        this.reapplySplitBounds(id);
        return;
      }
    }
    if (primaryTab) {
      this.#devtools.closeForTab(primaryTab.id);
      this.reapplySplitBounds(id);
    }
  }

  inspectAt(id: string, space: SpaceId, x: number, y: number): void {
    const target = this.#prepareDevToolsTarget(id, space, '检查元素');
    if (!target) return;
    this.#devtools.inspectAt(target.tab.id, target.wc, x, y);
    this.reapplySplitBounds(id);
  }

  setDevToolsDock(dock: DevToolsDockMode, size?: number): void {
    if (this.#layoutMode === 'split' && dock !== 'detach' && this.#selected) {
      const spaces = this.#deps.getLifecycle().spacesFor(this.#selected);
      if (spaces) {
        const splitTabs: Array<{ space: SpaceId; tabId: string }> = [];
        for (const s of SPACE_IDS) {
          const tabId = spaces[s].activeId;
          if (tabId) splitTabs.push({ space: s, tabId });
        }
        const activeId = this.#devtools.activeTabId;
        const openMatch =
          (activeId && this.#devtools.isOpen(activeId)
            ? splitTabs.find((item) => item.tabId === activeId)
            : undefined) ?? splitTabs.find((item) => this.#devtools.isOpen(item.tabId));
        if (openMatch) {
          if (spaces.active !== openMatch.space) {
            spaces.active = openMatch.space;
          }
          this.setSpaceLayoutMode('single');
        }
      }
    }
    this.#devtools.setDockConfig(dock, size);
    if (this.#selected) this.reapplySplitBounds(this.#selected);
    if (typeof size === 'number' && Number.isFinite(size) && (dock === 'right' || dock === 'bottom')) {
      this.#deps.onDevToolsSizeCommitted?.(dock, this.#devtools.dockSize);
    }
  }

  setDevToolsTheme(theme: 'dark' | 'light'): void {
    this.#devtools.setTheme(theme);
  }

  getDevToolsState(): { open: boolean; dock: DevToolsDockMode; size: number } {
    return this.#devtools.state();
  }

  findInPage(id: string, space: SpaceId, text: string, options: { forward?: boolean; findNext?: boolean } = {}): void {
    const wc = this.#deps.getLifecycle().spaceManager(id, space)?.active()?.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (!text) {
      wc.stopFindInPage('clearSelection');
      this.#deps.onFindResult?.({ envId: id, requestId: 0, activeMatchOrdinal: 0, matches: 0, finalUpdate: true });
      return;
    }
    wc.findInPage(text, {
      forward: options.forward ?? true,
      findNext: options.findNext ?? false,
    });
  }

  stopFindInPage(id: string, space: SpaceId): void {
    const wc = this.#deps.getLifecycle().spaceManager(id, space)?.peekActive()?.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.stopFindInPage('clearSelection');
  }

  setZoom(id: string, space: SpaceId, mode: 'in' | 'out' | 'reset' | number): { factor: number } {
    const wc = this.#deps.getLifecycle().spaceManager(id, space)?.active()?.webContents;
    if (!wc || wc.isDestroyed()) return { factor: 1 };
    const current = wc.getZoomFactor() || 1;
    let next = current;
    if (mode === 'reset') next = 1;
    else if (mode === 'in') next = Math.min(3, Math.round((current + 0.1) * 100) / 100);
    else if (mode === 'out') next = Math.max(0.5, Math.round((current - 0.1) * 100) / 100);
    else if (typeof mode === 'number' && Number.isFinite(mode)) {
      next = Math.max(0.25, Math.min(5, Math.round(mode * 100) / 100));
    }
    wc.setZoomFactor(next);
    const origin = this.#originOf(wc.getURL());
    if (origin) this.#deps.store.setDomainPref(id, origin, { zoomFactor: next });
    this.#deps.onChange();
    return { factor: next };
  }

  getZoom(id: string, space: SpaceId): { factor: number } {
    const wc = this.#deps.getLifecycle().spaceManager(id, space)?.peekActive()?.webContents;
    if (!wc || wc.isDestroyed()) return { factor: 1 };
    return { factor: Math.round((wc.getZoomFactor() || 1) * 100) / 100 };
  }

  applyOriginZoom(id: string, tab: Tab, url: string): void {
    const origin = this.#originOf(url);
    const pref = origin ? this.#deps.store.domainPref(id, origin) : undefined;
    const wc = tab.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (pref && Math.abs(pref.zoomFactor - 1) > 0.001) {
      wc.setZoomFactor(pref.zoomFactor);
    }
    const targetPreset = pref?.viewportPreset ?? this.#presets.get(`${id}:${tab.space}`) ?? this.#defaultViewport;
    const layout = computeSimulatedPageBounds(this.#spaceContainer(id, tab.space), targetPreset);
    const tabs = this.#deps.getLifecycle().spaceManager(id, tab.space);
    const controller = tabs?.controllerFor(tab.id);
    if (controller) {
      void controller.setViewportPreset(layout.preset, layout.scale).catch((err) => {
        console.warn(
          '[view-coordinator] setViewportPreset on zoom failed:',
          err instanceof Error ? err.message : String(err),
        );
      });
    }
    if (tabs && tabs.activeId === tab.id) {
      tabs.setViewport(layout.bounds);
      if (
        this.#selected === id &&
        (this.isSpaceSplit(id) || this.#deps.getLifecycle().activeSpaceOf(id) === tab.space)
      ) {
        this.#deps.getLeases().repositionShield(id, this.shieldBounds(id));
      }
      this.#deps.onChange();
    }
  }

  async setViewportPreset(id: string, space: SpaceId, preset: ViewportPresetId): Promise<{ preset: ViewportPresetId }> {
    const tabs = this.#deps.getLifecycle().spaceManager(id, space);
    const controller = tabs?.controller();
    const wc = tabs?.active()?.webContents;
    if (!tabs || !controller || !wc || wc.isDestroyed()) {
      throw Object.assign(new Error(`environment ${id} active tab is not ready`), { code: 'ENV_NOT_RUNNING' });
    }
    const layout = computeSimulatedPageBounds(this.#spaceContainer(id, space), preset);
    await controller.setViewportPreset(layout.preset, layout.scale);
    this.#presets.set(`${id}:${space}`, preset);
    const origin = this.#originOf(wc.getURL());
    if (origin) this.#deps.store.setDomainPref(id, origin, { viewportPreset: preset === 'auto' ? null : preset });
    tabs.setViewport(layout.bounds);
    if (this.#selected === id && (this.isSpaceSplit(id) || this.#deps.getLifecycle().activeSpaceOf(id) === space)) {
      this.#deps.getLeases().repositionShield(id, this.shieldBounds(id));
    }
    this.#deps.onChange();
    return { preset };
  }

  clearEnvPresets(id: string): void {
    this.#presets.delete(`${id}:person`);
    this.#presets.delete(`${id}:agent`);
  }

  getViewportPreset(id: string, space: SpaceId): { preset: ViewportPresetId } {
    const tabs = this.#deps.getLifecycle().spaceManager(id, space);
    const liveWc = tabs?.peekActive()?.webContents;
    const url = liveWc && !liveWc.isDestroyed() ? liveWc.getURL() : tabs?.activeState()?.url;
    const origin = url ? this.#originOf(url) : undefined;
    if (origin) {
      const saved = this.#deps.store.domainPref(id, origin)?.viewportPreset;
      if (saved) return { preset: saved };
    }
    return { preset: this.#presets.get(`${id}:${space}`) ?? this.#defaultViewport };
  }

  setDefaultPreferences(options: {
    dock?: DevToolsDockMode;
    defaultViewport?: ViewportPresetId;
    pageBorderRadius?: boolean;
    devtoolsRightSize?: number;
    devtoolsBottomSize?: number;
  }): void {
    if (options.dock) this.#devtools.setDefaultDock(options.dock);
    if (options.devtoolsRightSize !== undefined || options.devtoolsBottomSize !== undefined) {
      this.#devtools.setDefaultSizes({ right: options.devtoolsRightSize, bottom: options.devtoolsBottomSize });
    }
    if (options.defaultViewport) {
      this.#defaultViewport = options.defaultViewport;
      if (this.#selected) this.reapplySplitBounds(this.#selected);
    }
    if (typeof options.pageBorderRadius === 'boolean') {
      this.#layers.setPageRadius(options.pageBorderRadius ? 8 : 0);
    }
  }

  downloads(id?: string): DownloadItemInfo[] {
    return listDownloads(id);
  }

  revealDownload(downloadId: string): void {
    const target = getDownloadPath(downloadId);
    if (target) getElectron()?.shell?.showItemInFolder(target);
  }

  printPage(id: string, space: SpaceId): void {
    const wc = this.#deps.getLifecycle().spaceManager(id, space)?.active()?.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.print();
  }

  async savePageAs(id: string, space: SpaceId): Promise<{ saved: boolean; path?: string }> {
    const wc = this.#deps.getLifecycle().spaceManager(id, space)?.active()?.webContents;
    const dialogApi = getElectron()?.dialog;
    if (!wc || wc.isDestroyed() || !dialogApi) return { saved: false };
    const title = (wc.getTitle() || 'page').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 64);
    const result = await dialogApi.showSaveDialog(this.#window, {
      title: '将页面另存为',
      defaultPath: `${title}.html`,
      filters: [{ name: 'Webpage, Complete', extensions: ['html', 'htm'] }],
    });
    if (result.canceled || !result.filePath) return { saved: false };
    await wc.savePage(result.filePath, 'HTMLComplete');
    return { saved: true, path: result.filePath };
  }

  async handlePageContextMenu(id: string, space: SpaceId, tab: Tab, params: Electron.ContextMenuParams): Promise<void> {
    const wc = tab.webContents;
    if (!wc || wc.isDestroyed()) return;
    const canNavigate = this.#deps.getLeases().canHumanNavigate(id, space);
    const history = wc.navigationHistory;
    const items = buildPageContextMenu({
      x: params.x,
      y: params.y,
      pageURL: params.pageURL || wc.getURL(),
      linkURL: params.linkURL,
      srcURL: params.srcURL,
      mediaType: params.mediaType,
      selectionText: params.selectionText,
      isEditable: params.isEditable,
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
      canNavigate,
      editFlags: params.editFlags,
    });
    const popup = this.#deps.popupNativeMenu ?? (await import('../ui/native-menu.ts')).popupNativeMenu;
    const picked = await popup(this.#window, items);
    if (!picked || wc.isDestroyed()) return;
    const clipboardApi = getElectron()?.clipboard;
    switch (picked) {
      case 'link:openTab':
        if (canNavigate && params.linkURL) this.newTab(id, params.linkURL, { activate: true }, space);
        break;
      case 'link:copy':
        if (params.linkURL) clipboardApi?.writeText(params.linkURL);
        break;
      case 'image:openTab':
        if (canNavigate && params.srcURL) this.newTab(id, params.srcURL, { activate: true }, space);
        break;
      case 'image:copy':
        wc.copyImageAt(params.x, params.y);
        break;
      case 'image:copyUrl':
        if (params.srcURL) clipboardApi?.writeText(params.srcURL);
        break;
      case 'image:saveAs':
        if (params.srcURL) wc.downloadURL(params.srcURL);
        break;
      case 'edit:undo':
        wc.undo();
        break;
      case 'edit:redo':
        wc.redo();
        break;
      case 'edit:cut':
        wc.cut();
        break;
      case 'edit:copy':
        wc.copy();
        break;
      case 'edit:paste':
        wc.paste();
        break;
      case 'edit:selectAll':
        wc.selectAll();
        break;
      case 'nav:back':
        if (canNavigate) this.humanNavigate(id, { kind: 'back' }, space);
        break;
      case 'nav:forward':
        if (canNavigate) this.humanNavigate(id, { kind: 'forward' }, space);
        break;
      case 'nav:reload':
        if (canNavigate) this.humanNavigate(id, { kind: 'reload' }, space);
        break;
      case 'nav:hardReload':
        if (canNavigate) this.humanNavigate(id, { kind: 'hardReload' }, space);
        break;
      case 'page:saveAs':
        await this.savePageAs(id, space);
        break;
      case 'page:print':
        this.printPage(id, space);
        break;
      case 'page:viewSource': {
        const url = params.pageURL || wc.getURL();
        if (canNavigate && url && !url.startsWith('view-source:')) {
          this.newTab(id, `view-source:${url}`, { activate: true }, space);
        }
        break;
      }
      case 'devtools:inspect':
        if (canNavigate) this.inspectAt(id, space, params.x, params.y);
        break;
      default:
        break;
    }
  }

  focusWindow(): { x: number; y: number; width: number; height: number } {
    return this.#window.getBounds();
  }

  hideWindow(): void {
    this.#window.hide();
    if (process.platform === 'darwin') getElectron()?.app?.dock?.hide();
    this.#syncHiddenFocus();
    this.#deps.onChange();
  }

  showWindow(focus = false): void {
    this.#ensureOnScreen();
    if (focus) {
      if (process.platform === 'darwin') getElectron()?.app?.dock?.show();
      this.#window.show();
      this.#window.focus();
      this.focusDisplayedPage(undefined, { forceRealFocus: true });
    } else {
      this.#window.showInactive();
      this.#window.blur();
    }
    this.#deps.onChange();
  }

  focusDisplayedPage(id?: string, options?: { forceRealFocus?: boolean }): void {
    if (id && id !== this.#selected) return;
    const selected = this.#selected;
    if (!selected) return;
    this.restoreDisplayedFocus(this.#deps.getLifecycle().spaceManager(selected), options);
  }

  restoreDisplayedFocus(tabs: TabManagerLike | undefined, options?: { forceRealFocus?: boolean }): void {
    const liveTab = tabs?.peekActive ? tabs.peekActive() : tabs?.active();
    const wc = liveTab?.webContents;
    const ctrl = tabs?.peekController ? tabs.peekController() : tabs?.controller();
    const winVisible = !this.#window.isDestroyed() && this.#window.isVisible();
    const winFocused = !this.#window.isDestroyed() && this.#window.isFocused();
    if ((options?.forceRealFocus || (winVisible && winFocused)) && wc && !wc.isDestroyed()) {
      void ctrl?.clearEmulatedFocus().catch((err) => {
        console.warn('[view-coordinator] clearEmulatedFocus failed:', err instanceof Error ? err.message : String(err));
      });
      wc.focus();
      return;
    }
    void ctrl?.emulateFocus().catch((err) => {
      console.warn('[view-coordinator] emulateFocus failed:', err instanceof Error ? err.message : String(err));
    });
  }

  async focusForInput(id: string, space: SpaceId = 'agent'): Promise<void> {
    const lifecycle = this.#deps.getLifecycle();
    const tabs = lifecycle.spaceManager(id, space);
    const controller = tabs?.controller();
    if (!controller || !tabs?.active()) return;
    const splitActive = this.isSpaceSplit(id);
    const otherSpace: SpaceId = space === 'agent' ? 'person' : 'agent';
    const otherWc = splitActive ? lifecycle.spaceManager(id, otherSpace)?.peekActive()?.webContents : undefined;
    const oppositeFocused = Boolean(otherWc && !otherWc.isDestroyed() && otherWc.isFocused());
    // 双面同屏下 Agent 侧操作或对侧人工视图正在聚焦时一律走焦点仿真，绝不抢走左侧人工键盘焦点
    const emulate =
      (splitActive && (space === 'agent' || oppositeFocused)) ||
      shouldEmulateRenderFocus({
        windowVisible: !this.#window.isDestroyed() && this.#window.isVisible(),
        windowFocused: !this.#window.isDestroyed() && this.#window.isFocused(),
        isSelected: id === this.#selected,
        isActiveSpace: space === lifecycle.activeSpaceOf(id),
        mountedInHiddenHost: tabs.attachedBelow,
      });
    if (!emulate) {
      void controller.clearEmulatedFocus().catch((err) => {
        console.warn('[view-coordinator] clearEmulatedFocus failed:', err instanceof Error ? err.message : String(err));
      });
      controller.webContents.focus();
      return;
    }
    await controller.emulateFocus().catch((err) => {
      console.warn('[view-coordinator] emulateFocus failed:', err instanceof Error ? err.message : String(err));
    });
  }

  /** 确保隐藏/失焦/后台视图的合成器与 rAF 保持唤醒以便截图；不抢前台且不夺取地址栏键盘焦点。 */
  async ensureRenderFocus(id: string, space: SpaceId = 'agent'): Promise<void> {
    const lifecycle = this.#deps.getLifecycle();
    const tabs = lifecycle.spaceManager(id, space);
    const controller = tabs?.controller();
    if (!controller || !tabs?.active()) return;
    const splitActive = this.isSpaceSplit(id);
    const otherSpace: SpaceId = space === 'agent' ? 'person' : 'agent';
    const otherWc = splitActive ? lifecycle.spaceManager(id, otherSpace)?.peekActive()?.webContents : undefined;
    const oppositeFocused = Boolean(otherWc && !otherWc.isDestroyed() && otherWc.isFocused());
    const emulate =
      (splitActive && (space === 'agent' || oppositeFocused)) ||
      shouldEmulateRenderFocus({
        windowVisible: !this.#window.isDestroyed() && this.#window.isVisible(),
        windowFocused: !this.#window.isDestroyed() && this.#window.isFocused(),
        isSelected: id === this.#selected,
        isActiveSpace: space === lifecycle.activeSpaceOf(id),
        mountedInHiddenHost: tabs.attachedBelow,
      });
    if (!emulate) return;
    await controller.emulateFocus().catch((err) => {
      console.warn('[view-coordinator] emulateFocus failed:', err instanceof Error ? err.message : String(err));
    });
  }

  evalInRenderer<T = unknown>(script: string): Promise<T> {
    return this.#window.webContents.executeJavaScript(script, true) as Promise<T>;
  }

  sendShortcut(shortcut: BrowserShortcut): void {
    if (shortcut === 'focusAddress' && !this.#window.isDestroyed()) {
      this.#window.webContents.focus();
    }
    this.#window.webContents.send('browser:shortcut', shortcut);
  }

  layout(): {
    viewport: ViewportRect;
    selected?: string;
    viewBounds?: unknown;
    showing: string[];
    attachedBelow: string[];
    focusedEnv?: string;
    windowFocused: boolean;
    windowVisible: boolean;
    windowBounds: { x: number; y: number; width: number; height: number };
    windowOpacity: number;
    telemetryWrite: { writes: number; ms: number };
    viewVisible: boolean;
    devToolsOpen: boolean;
    webContents: number;
    running: number;
    maxRunning: number;
    shieldAttached: boolean;
    owner: ControlOwner;
    activeSpace?: SpaceId;
    spaces: Array<{ envId: string; space: SpaceId; showing: boolean; attachedBelow: boolean }>;
  } {
    const lifecycle = this.#deps.getLifecycle();
    const leases = this.#deps.getLeases();
    const tabs = this.#selected ? lifecycle.spaceManager(this.#selected) : undefined;
    const entries = lifecycle.allSpacesEntries();
    const allSpaces = entries.flatMap(([envId, spaces]) =>
      SPACE_IDS.map((space) => ({
        envId,
        space,
        showing: spaces[space].showing,
        attachedBelow: spaces[space].attachedBelow,
      })),
    );
    const entryMap = new Map(entries);
    const owner: ControlOwner = this.#selected ? (leases.rawLease(this.#selected)?.owner ?? 'none') : 'none';
    return {
      viewport: this.#layers.viewport(),
      selected: this.#selected,
      viewBounds: tabs?.peekActive()?.view.getBounds(),
      showing: [...new Set(allSpaces.filter((item) => item.showing).map((item) => item.envId))],
      attachedBelow: [...new Set(allSpaces.filter((item) => item.attachedBelow).map((item) => item.envId))],
      focusedEnv:
        allSpaces.find((item) => entryMap.get(item.envId)?.[item.space].peekActive()?.webContents?.isFocused())
          ?.envId ?? (this.#selected && tabs?.showing ? this.#selected : undefined),
      windowFocused: this.#window.isFocused(),
      windowVisible: this.#window.isVisible(),
      windowBounds: this.#window.getBounds(),
      windowOpacity: this.#window.getOpacity(),
      telemetryWrite: this.#deps.sessions.telemetryWriteStats,
      viewVisible: tabs?.viewVisible ?? true,
      devToolsOpen: this.#devtools.isOpen() || (tabs?.devToolsOpen ?? false),
      webContents: getElectron()?.webContents?.getAllWebContents().length ?? 0,
      running: entries.length,
      maxRunning: lifecycle.maxRunning,
      shieldAttached: this.#selected ? leases.shieldAttached(this.#selected) : false,
      owner,
      activeSpace: this.#selected ? lifecycle.activeSpaceOf(this.#selected) : undefined,
      spaces: allSpaces,
    };
  }

  #requireTabs(id: string, space: SpaceId = this.#deps.getLifecycle().activeSpaceOf(id)): TabManager {
    const tabs = this.#deps.getLifecycle().spaceManager(id, space);
    if (!tabs) {
      throw Object.assign(new Error(`environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
    }
    return tabs;
  }

  /**
   * 单源显示调和原语：统一处理单/双面槽位挂载、停靠 DevTools 自动退出守卫、
   * 退出双面时后台空间模拟视口/缩放重置、护盾同步与窗口可见性焦点对齐。
   */
  #reconcileDisplay(
    id: string,
    options: { detachFirst?: boolean; exitedSplit?: boolean } = {},
  ): { exitedSplit: boolean } {
    if (this.#selected !== id || this.#reconciling) return { exitedSplit: false };
    this.#reconciling = true;
    try {
      const spaces = this.#deps.getLifecycle().spacesFor(id);
      if (!spaces) {
        const wasSplit = this.#layoutMode === 'split';
        this.#setLayoutMode('single');
        this.#devtools.activateTab(undefined);
        if (this.#layers.slotView('pageSecondary') !== undefined) {
          this.#layers.setSlot('pageSecondary', undefined);
        }
        return { exitedSplit: wasSplit };
      }

      const splitActiveTabIds = [spaces.person.activeId, spaces.agent.activeId].filter((tabId): tabId is string =>
        Boolean(tabId),
      );
      let detachFirst = Boolean(options.detachFirst);
      let exitedSplit = Boolean(options.exitedSplit);

      // 入口统一守卫：双面态下任一活跃标签存在停靠 DevTools 时自动退回 single，并将 spaces.active 对齐到停靠空间
      if (this.#layoutMode === 'split' && this.#devtools.hasDockedOpenForTabs(splitActiveTabIds)) {
        const currentTabId = spaces[spaces.active].activeId;
        if (!currentTabId || !this.#devtools.isDockedOpen(currentTabId)) {
          const dockedSpace = SPACE_IDS.find((s) => {
            const tabId = spaces[s].activeId;
            return Boolean(tabId && this.#devtools.isDockedOpen(tabId));
          });
          if (dockedSpace) spaces.active = dockedSpace;
        }
        detachFirst = true;
        exitedSplit = true;
        this.#setLayoutMode('single');
      }

      if (detachFirst) {
        this.#detachBothSpaces(id);
        this.#deps.getLeases().detachShieldOnly(id);
      }

      const visible = this.#layers.viewVisible();

      if (this.#layoutMode === 'split') {
        this.#devtools.syncSplitActiveTab(splitActiveTabIds);
        const rects = this.#splitRects ?? this.#defaultSplitRects();
        const personLayout = this.#layoutForContainer(id, 'person', rects.primary);
        spaces.person.setViewport(personLayout.bounds);
        spaces.person.setViewVisible(visible);
        spaces.person.attach('page');
        this.#syncControllerViewport(id, 'person', personLayout);

        if (spaces.agent.size > 0) {
          const agentLayout = this.#layoutForContainer(id, 'agent', rects.secondary);
          spaces.agent.setViewport(agentLayout.bounds);
          spaces.agent.setViewVisible(visible);
          spaces.agent.attach('pageSecondary');
          this.#syncControllerViewport(id, 'agent', agentLayout);
        } else {
          spaces.agent.detach();
          if (this.#layers.slotView('pageSecondary') !== undefined) {
            this.#layers.setSlot('pageSecondary', undefined);
          }
        }
        this.#deps.getLeases().syncShield(id, { createIfMissing: true });
        this.#deps.getLeases().repositionShield(id, this.shieldBounds(id));
        this.#syncDisplayedVisibilityFocus();
        return { exitedSplit: false };
      }

      if (this.#layers.slotView('pageSecondary') !== undefined) {
        this.#layers.setSlot('pageSecondary', undefined);
      }
      const activeSpace = spaces.active;
      const inactiveSpace: SpaceId = activeSpace === 'person' ? 'agent' : 'person';
      if (exitedSplit) {
        this.#resetSpaceToSingleViewport(id, inactiveSpace);
      }
      const activeTarget = spaces[activeSpace];
      this.#devtools.activateTab(activeTarget.activeId);
      const layout = this.#layoutFor(id, activeSpace);
      activeTarget.setViewport(layout.bounds);
      activeTarget.setViewVisible(visible);
      activeTarget.attach('page');
      this.#syncControllerViewport(id, activeSpace, layout);
      this.#devtools.syncVisibility();
      this.#deps.getLeases().syncShield(id, { createIfMissing: true });
      this.#syncDisplayedVisibilityFocus();
      return { exitedSplit };
    } finally {
      this.#reconciling = false;
    }
  }

  /** 单源视口矩形与模拟视口同步原语（覆盖单面与双面态）。 */
  #syncSplitBounds(id: string, options: { syncEmulation?: boolean; syncVisibility?: boolean } = {}): void {
    if (this.#selected !== id) return;
    const syncEmulation = options.syncEmulation !== false;
    const syncVisibility = options.syncVisibility === true;
    const visible = this.#layers.viewVisible();

    if (this.#layoutMode === 'split') {
      const rects = this.#splitRects ?? this.#defaultSplitRects();
      const spaces = this.#deps.getLifecycle().spacesFor(id);
      if (spaces) {
        const personLayout = this.#layoutForContainer(id, 'person', rects.primary);
        spaces.person.setViewport(personLayout.bounds);
        if (syncVisibility) spaces.person.setViewVisible(visible);
        if (syncEmulation) this.#syncControllerViewport(id, 'person', personLayout);
        if (spaces.agent.size > 0) {
          const agentLayout = this.#layoutForContainer(id, 'agent', rects.secondary);
          spaces.agent.setViewport(agentLayout.bounds);
          if (syncVisibility) spaces.agent.setViewVisible(visible);
          if (syncEmulation) this.#syncControllerViewport(id, 'agent', agentLayout);
        }
      }
      this.#deps.getLeases().repositionShield(id, this.shieldBounds(id));
      return;
    }

    const split = this.#devtools.computeSplitBounds();
    const activeSpace = this.#deps.getLifecycle().activeSpaceOf(id);
    const layout = this.#layoutForContainer(id, activeSpace, split.page);
    const activeTabs = this.#deps.getLifecycle().spaceManager(id, activeSpace);
    activeTabs?.setViewport(layout.bounds);
    if (syncVisibility) activeTabs?.setViewVisible(visible);
    this.#deps.getLeases().repositionShield(id, layout.bounds);
    if (syncEmulation) this.#syncControllerViewport(id, activeSpace, layout);
  }

  /** 退出双面时将不再展示的后台空间重置回单面容器视口与缩放，避免窄分屏模拟视口串态。 */
  #resetSpaceToSingleViewport(id: string, space: SpaceId): void {
    const spaces = this.#deps.getLifecycle().spacesFor(id);
    if (!spaces) return;
    const container = this.#layers.isViewportReady() ? this.#layers.viewport() : this.#splitPageContainer();
    const layout = this.#layoutForContainer(id, space, container);
    spaces[space].setViewport(layout.bounds);
    this.#syncControllerViewport(id, space, layout);
  }

  #resetSpacesToSingleViewport(id: string): void {
    for (const space of SPACE_IDS) {
      this.#resetSpaceToSingleViewport(id, space);
    }
  }

  #afterTabChange(id: string): void {
    if (this.#selected === id) {
      this.#reconcileDisplay(id);
    }
    this.#deps.onChange();
  }

  #prepareDevToolsTarget(
    id: string,
    space: SpaceId,
    busyVerb: string,
    dock?: DevToolsDockMode,
  ): { tab: Tab; wc: Electron.WebContents } | undefined {
    if (space === 'agent' && this.#deps.getLeases().isAgentControlling(id)) {
      throw Object.assign(new Error(`ENV_BUSY: Agent 正在操作 ${id}，请先接管控制权再${busyVerb}`), {
        code: 'ENV_BUSY',
      });
    }
    const effectiveDock = dock ?? this.#devtools.state().dock;
    const tab = this.#deps.getLifecycle().spaceManager(id, space)?.active();
    const wc = tab?.webContents;
    const hasValidTarget = Boolean(tab && wc && !wc.isDestroyed());
    if (!hasValidTarget || !tab || !wc) return undefined;
    if (shouldExitSplitForDevTools({ isSplit: this.#layoutMode === 'split', effectiveDock, hasValidTarget })) {
      this.setSpaceLayoutMode('single');
    }
    if (this.#selected !== id) this.select(id, space);
    else if (
      shouldSwitchSpaceForDevTools({
        isSplit: this.isSpaceSplit(id),
        effectiveDock,
        activeSpace: this.#deps.getLifecycle().activeSpaceOf(id),
        targetSpace: space,
      })
    ) {
      this.selectSpace(id, space);
    }
    return { tab, wc };
  }

  #defaultSplitRects(): SplitViewportRects {
    const container = this.#splitPageContainer();
    const gap = 6;
    const half = Math.max(100, Math.floor((container.width - gap) / 2));
    const y = container.y + SPLIT_PANE_HEADER_HEIGHT;
    const height = Math.max(100, container.height - SPLIT_PANE_HEADER_HEIGHT);
    return {
      primary: { x: container.x, y, width: half, height },
      secondary: {
        x: container.x + half + gap,
        y,
        width: Math.max(100, container.width - half - gap),
        height,
      },
    };
  }

  #baselineViewportFromSplit(rects: SplitViewportRects): ViewportRect {
    const minX = Math.min(rects.primary.x, rects.secondary.x);
    const minY = Math.min(rects.primary.y, rects.secondary.y);
    const maxX = Math.max(rects.primary.x + rects.primary.width, rects.secondary.x + rects.secondary.width);
    const maxY = Math.max(rects.primary.y + rects.primary.height, rects.secondary.y + rects.secondary.height);
    const headerOffset = Math.min(SPLIT_PANE_HEADER_HEIGHT, Math.max(0, minY));
    return {
      x: minX,
      y: minY - headerOffset,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY + headerOffset),
    };
  }

  #detachBothSpaces(id: string): void {
    const spaces = this.#deps.getLifecycle().spacesFor(id);
    if (spaces) {
      for (const space of SPACE_IDS) {
        spaces[space].detach();
      }
    }
    // 仅允许当前选中环境清理全局 'pageSecondary' 槽，绝不误摘前台正在显示的他环境 Agent 视图
    if (
      shouldClearPageSecondaryOnStop({
        stoppedEnvId: id,
        selectedEnvId: this.#selected,
      }) &&
      this.#layers.slotView('pageSecondary') !== undefined
    ) {
      this.#layers.setSlot('pageSecondary', undefined);
    }
  }

  #detachSelected(): void {
    if (!this.#selected) return;
    const prevId = this.#selected;
    const wasSplit = this.#layoutMode === 'split';
    this.#devtools.activateTab(undefined);
    this.#detachBothSpaces(prevId);
    if (wasSplit) {
      this.#resetSpacesToSingleViewport(prevId);
    }
    this.#deps.getLeases().detachShieldOnly(prevId);
  }

  #syncAfterDevToolsChange(): void {
    if (this.#selected) this.#syncSplitBounds(this.#selected);
    this.#deps.onChange();
  }

  /**
   * 仅在窗口坐标完全脱离所有现存显示器（例如外接屏被物理拔掉）时，
   * 将窗口贴回距它最近的那块屏的工作区中央；窗口仍在任一显示器工作区内时保持原位不动。
   */
  #ensureOnScreen(): void {
    const screenApi = getElectron()?.screen;
    if (!screenApi) return;
    const bounds = this.#window.getBounds();
    const next = placeWindowOnItsDisplay(
      bounds,
      screenApi.getAllDisplays().map((display) => ({ bounds: display.bounds, workArea: display.workArea })),
    );
    if (next.x === bounds.x && next.y === bounds.y && next.width === bounds.width && next.height === bounds.height) {
      return;
    }
    this.#window.setBounds(next);
  }

  #syncHiddenFocus(): void {
    if (this.#window.isDestroyed() || !this.#selected) return;
    const lifecycle = this.#deps.getLifecycle();
    const targetSpaces: readonly SpaceId[] =
      this.#layoutMode === 'split' ? SPACE_IDS : [lifecycle.activeSpaceOf(this.#selected)];
    for (const space of targetSpaces) {
      const tabs = lifecycle.spaceManager(this.#selected, space);
      const ctrl = tabs?.peekController ? tabs.peekController() : tabs?.controller();
      void ctrl?.emulateFocus().catch((err) => {
        console.warn('[view-coordinator] emulateFocus failed:', err instanceof Error ? err.message : String(err));
      });
    }
  }

  #clearDisplayedEmulatedFocus(): void {
    if (this.#window.isDestroyed() || !this.#selected) return;
    const lifecycle = this.#deps.getLifecycle();
    const targetSpace = this.#layoutMode === 'split' ? 'person' : lifecycle.activeSpaceOf(this.#selected);
    const tabs = lifecycle.spaceManager(this.#selected, targetSpace);
    const ctrl = tabs?.peekController ? tabs.peekController() : tabs?.controller();
    void ctrl?.clearEmulatedFocus().catch((err) => {
      console.warn('[view-coordinator] clearEmulatedFocus failed:', err instanceof Error ? err.message : String(err));
    });
  }

  #syncDisplayedVisibilityFocus(): void {
    if (this.#window.isDestroyed() || !this.#selected) return;
    if (!this.#window.isVisible()) this.#syncHiddenFocus();
    else if (this.#window.isFocused()) this.#clearDisplayedEmulatedFocus();
  }

  #originOf(rawUrl: string): string | undefined {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
      return u.origin;
    } catch {
      return undefined;
    }
  }
}

function targetChangedError(): Error & { code: string } {
  return Object.assign(new Error('TARGET_CHANGED: 页面已切换或刷新'), { code: 'TARGET_CHANGED' });
}

function isValidRect(rect?: ViewportRect): rect is ViewportRect {
  return Boolean(
    rect &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0,
  );
}

function parseSplitterInput(raw: unknown): DevToolsSplitterInput | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const msg = raw as Record<string, unknown>;
  if (msg.type === 'reset') return { type: 'reset' };
  if (msg.type !== 'start' && msg.type !== 'move' && msg.type !== 'end') return undefined;
  const screenX = Number(msg.screenX);
  const screenY = Number(msg.screenY);
  if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) return undefined;
  if (msg.type === 'end') {
    return { type: 'end', screenX, screenY, cancel: Boolean(msg.cancel) };
  }
  return { type: msg.type, screenX, screenY };
}
