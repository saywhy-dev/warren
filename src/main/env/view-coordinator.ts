import electron, { type BrowserWindow, type Session, type WebContents, type WebContentsView } from 'electron';
import type { X509Certificate } from 'node:crypto';
import path from 'node:path';
import type { BrowserController } from '../browser/controller.ts';
import type { EnvPending } from '../browser/pending.ts';
import { redactUrl } from '../../shared/redact.ts';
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
  PreviewCaptureMode,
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
  WindowSurfaceState,
} from '../../shared/types.ts';
import { computeSimulatedPageBounds, type SimulatedPageLayout } from '../../shared/viewport-presets.ts';
import { PageOps } from './page-ops.ts';
import {
  PreviewCaptureQueue,
  pageKeyId,
  type PreviewCaptureContext,
  type PreviewCaptureTask,
  type WindowSurfaceTargetLike,
} from './preview-capture-queue.ts';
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
    Partial<Pick<EnvLifecycle, 'monoNow' | 'ensureNetworkSynced'>>;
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
  onDomainPrefsChanged?: (envId: string) => void;
  onPagePrefsChanged?: (envId?: string) => void;
  onTargetUrl?: (payload: { envId: string; url: string }) => void;
  onFindResult?: (result: FindInPageResult) => void;
  onDevToolsSizeCommitted?: (mode: 'right' | 'bottom', size: number) => void;
  onSpaceLayoutModeChange?: (mode: SpaceLayoutMode) => void;
  onSurfaceStateChange?: (state: WindowSurfaceState) => void;
  /** 动态插件快捷键拦截回调（接入 Tab 与停靠 DevTools 的 before-input-event，PB3）。 */
  onPluginShortcutInput?: (event: Electron.Event, input: Electron.Input) => boolean;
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
  previewQueue?: PreviewCaptureQueue;
}

/**
 * 纯原生视图、槽位层序与焦点协调器：
 * 负责 `select` / `selectSpace`、标签集合、`WindowLayerManager` 7 层槽位编排、
 * `DevToolsHost` 停靠/分割与视口同步、窗口显隐与焦点仿真。
 * 页面级操作委托 `PageOps`（`page-ops.ts`），缩略图抓拍委托 `PreviewCaptureQueue`（`preview-capture-queue.ts`）。
 */
export class EnvViewCoordinator {
  #deps: ViewCoordinatorDeps;
  #window: BrowserWindow;
  #layers: WindowLayerManager;
  #backgroundHost: BackgroundHostLike;
  #devtools: DevToolsHost;
  #pageOps: PageOps;
  #previewQueue: PreviewCaptureQueue;
  #selected?: string;
  #layoutMode: SpaceLayoutMode = 'single';
  #splitRects?: SplitViewportRects;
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
        onBeforeInput: (event, input) => {
          this.#deps.onPluginShortcutInput?.(event, input);
        },
      },
    );
    this.#pageOps = new PageOps({
      store: deps.store,
      getSpaceManager: (id, space) => this.#deps.getLifecycle().spaceManager(id, space),
      getActiveSpace: (id) => this.#deps.getLifecycle().activeSpaceOf(id),
      getContainerRect: (id, space) => this.#spaceContainer(id, space),
      onGeometryChanged: (id, space) => {
        if (this.#selected === id && (this.isSpaceSplit(id) || this.#deps.getLifecycle().activeSpaceOf(id) === space)) {
          this.#deps.getLeases().repositionShield(id, this.shieldBounds(id));
        }
      },
      ensureController: (id, ref, space) => this.controllerFor(id, ref, space),
      newTab: (id, url, options, space) => this.newTab(id, url, options, space),
      inspectAt: (id, space, x, y) => this.inspectAt(id, space, x, y),
      leases: {
        assertHumanAgentWritable: (id) => this.#deps.getLeases().assertHumanAgentWritable(id),
        canHumanNavigate: (id, space) => this.#deps.getLeases().canHumanNavigate(id, space),
      },
      onChange: () => this.#deps.onChange(),
      onDomainPrefsChanged: deps.onDomainPrefsChanged,
      onPagePrefsChanged: deps.onPagePrefsChanged,
      onFindResult: deps.onFindResult,
      ensureNetworkSynced: (id) => this.#deps.getLifecycle().ensureNetworkSynced?.(id) ?? Promise.resolve(),
      platform: {
        saveDialog: async (options) =>
          (await getElectron()?.dialog?.showSaveDialog(this.#window, options)) ?? { canceled: true },
        writeClipboardText: (text) => {
          void getElectron()?.clipboard?.writeText(text);
        },
        showItemInFolder: (filePath) => getElectron()?.shell?.showItemInFolder(filePath),
        popupNativeMenu: async (items) => {
          const popup = this.#deps.popupNativeMenu ?? (await import('../ui/native-menu.ts')).popupNativeMenu;
          return popup(this.#window, items);
        },
      },
    });
    const safeSurfaceTarget: WindowSurfaceTargetLike = {
      isVisible: () => (typeof this.#window.isVisible === 'function' ? this.#window.isVisible() : true),
      isMinimized: () => (typeof this.#window.isMinimized === 'function' ? this.#window.isMinimized() : false),
      isDestroyed: () => (typeof this.#window.isDestroyed === 'function' ? this.#window.isDestroyed() : false),
      on: (event, listener) => (this.#window as unknown as WindowSurfaceTargetLike).on?.(event, listener),
      off: (event, listener) => {
        const winLike = this.#window as unknown as WindowSurfaceTargetLike;
        if (typeof winLike.off === 'function') winLike.off(event, listener);
        else winLike.removeListener?.(event, listener);
      },
    };
    this.#previewQueue =
      deps.previewQueue ??
      new PreviewCaptureQueue({
        captureOne: (task, ctx) => this.#captureSingleThumbnail(task, ctx),
        captureTimeoutMs: deps.captureThumbnailTimeoutMs ?? CAPTURE_THUMBNAIL_TIMEOUT_MS,
        initialSurfaceState: {
          visible: !safeSurfaceTarget.isDestroyed() && safeSurfaceTarget.isVisible(),
          minimized: !safeSurfaceTarget.isDestroyed() && safeSurfaceTarget.isMinimized(),
          destroyed: safeSurfaceTarget.isDestroyed(),
        },
        onSurfaceStateChange: (state) => this.#deps.onSurfaceStateChange?.(state),
      });
    if (!deps.previewQueue && typeof this.#window.on === 'function') {
      this.#previewQueue.attachWindow(safeSurfaceTarget);
    }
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

  get pageOps(): PageOps {
    return this.#pageOps;
  }

  get previewQueue(): PreviewCaptureQueue {
    return this.#previewQueue;
  }

  windowSurfaceState(): WindowSurfaceState {
    return this.#previewQueue.surfaceState;
  }

  attachSurfaceWindow(win: WindowSurfaceTargetLike, options?: { startHidden?: boolean }): () => void {
    return this.#previewQueue.attachWindow(win, options);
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
    this.#previewQueue.clearEnv(id);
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
      ensureNetworkSynced: () => this.#deps.getLifecycle().ensureNetworkSynced?.(id) ?? Promise.resolve(),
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
      onBeforeInput: (event, input) => Boolean(this.#deps.onPluginShortcutInput?.(event, input)),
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
          record: (type: string, message: string) => this.#deps.store.record(makeEvent(type, message, 'agent', id)),
          ensureNetworkSynced: () => this.#deps.getLifecycle().ensureNetworkSynced?.(id) ?? Promise.resolve(),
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
    return this.#pageOps.navState(id, space);
  }

  humanNavigate(
    id: string,
    action: NavigationAction,
    space: SpaceId = this.#deps.getLifecycle().activeSpaceOf(id),
  ): NavigationState {
    return this.#pageOps.humanNavigate(id, action, space);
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
  reloadTab(
    id: string,
    space: SpaceId,
    ref: TabRef,
    options?: { hard?: boolean; expectedDocumentVersion?: number },
  ): Promise<TabListItem> {
    return this.#pageOps.reloadTab(id, space, ref, options);
  }

  /** 同步渲染层当前可见的缩略图 `PageKey` 集合，立即撤销滚出视口的排队/在途 `auto-poll` 抓图。 */
  setVisiblePreviewKeys(keys: ReadonlyArray<PageKey>): void {
    this.#previewQueue.setVisibleKeys(keys);
  }

  /** 清除可见订阅集覆盖（恢复接受所有显式传入的非空请求）。 */
  clearVisiblePreviewKeys(): void {
    this.#previewQueue.clearVisibleKeysFilter();
  }

  /**
   * 按需抓拍运行中环境缩略图（委托 `PreviewCaptureQueue` 实施窗口可见性硬门控、单飞去重与全局并发 3）。
   * 空请求列表严格返回 `[]` 且 0 次 `capturePage`（绝不回退抓全部运行环境）。
   */
  async captureThumbnails(
    requests?: ReadonlyArray<string | PreviewRequest>,
    options?: { mode?: PreviewCaptureMode },
  ): Promise<EnvironmentThumbnailItem[]> {
    const mode: PreviewCaptureMode = options?.mode ?? 'auto-poll';
    if (!Array.isArray(requests) || requests.length === 0) {
      if (mode === 'auto-poll') this.#previewQueue.setVisibleKeys([]);
      return [];
    }
    const normalized: PreviewRequest[] = [];
    const seen = new Set<string>();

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
    if (normalized.length === 0) return [];

    // 原生窗口不可见硬拦截：绝不触达 webContents.capturePage
    if (!this.#previewQueue.surfaceVisible) {
      const now = Date.now();
      return normalized.map((req) => {
        const purpose: PreviewPurpose = req.purpose ?? 'workspace-current';
        return {
          envId: req.envId,
          space: purpose === 'agent-task' ? 'agent' : (req.expectedSpace ?? 'person'),
          capturedAt: now,
          skippedReason: 'WINDOW_HIDDEN',
          error: 'WINDOW_HIDDEN',
          purpose,
        };
      });
    }

    const entries = this.#deps.getLifecycle().allSpacesEntries();
    const entryMap = new Map(entries);
    const results: Array<EnvironmentThumbnailItem | undefined> = [];
    const queued: Array<{ index: number; task: PreviewCaptureTask }> = [];

    for (let index = 0; index < normalized.length; index += 1) {
      const req = normalized[index]!;
      const purpose: PreviewPurpose = req.purpose ?? 'workspace-current';
      const spaces = entryMap.get(req.envId);
      if (!spaces) {
        results[index] = {
          envId: req.envId,
          space: purpose === 'agent-task' ? 'agent' : (req.expectedSpace ?? 'person'),
          capturedAt: Date.now(),
          error: 'environment not running',
          purpose,
          targetAbsentReason: 'env-stopped',
        };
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
      queued.push({
        index,
        task: {
          key: beforeTarget.key,
          purpose,
          request: req,
        },
      });
    }

    if (queued.length > 0) {
      const uniqueTasks: PreviewCaptureTask[] = [];
      const seenPageKeys = new Set<string>();
      for (const item of queued) {
        const keyId = pageKeyId(item.task.key);
        if (seenPageKeys.has(keyId)) continue;
        seenPageKeys.add(keyId);
        uniqueTasks.push(item.task);
      }
      if (mode === 'auto-poll') {
        this.#previewQueue.setVisibleKeys(uniqueTasks.map((item) => item.key));
      }
      const captured = await this.#previewQueue.captureBatch(uniqueTasks, { mode });
      const byKeyId = new Map<string, EnvironmentThumbnailItem>();
      for (let i = 0; i < uniqueTasks.length; i += 1) {
        const item = captured[i];
        if (item) byKeyId.set(pageKeyId(uniqueTasks[i]!.key), item);
      }
      for (const entry of queued) {
        const item = byKeyId.get(pageKeyId(entry.task.key));
        if (item) results[entry.index] = item;
      }
    } else if (mode === 'auto-poll') {
      this.#previewQueue.setVisibleKeys([]);
    }

    return results.filter((item): item is EnvironmentThumbnailItem => item !== undefined);
  }

  async #captureSingleThumbnail(
    task: PreviewCaptureTask,
    ctx: PreviewCaptureContext,
  ): Promise<EnvironmentThumbnailItem> {
    const req = task.request ?? { envId: task.key.envId, purpose: task.purpose ?? 'workspace-current' };
    const purpose: PreviewPurpose = task.purpose ?? req.purpose ?? 'workspace-current';
    const beforeKey = task.key;
    const space = beforeKey.spaceId;

    if (ctx.isAbandoned() || ctx.signal.aborted || !this.#previewQueue.surfaceVisible) {
      return {
        envId: beforeKey.envId,
        space,
        tabId: beforeKey.tabId,
        documentVersion: beforeKey.documentVersion,
        actualKey: beforeKey,
        capturedAt: Date.now(),
        purpose,
        skippedReason: 'WINDOW_HIDDEN',
        error: 'WINDOW_HIDDEN',
      };
    }

    const spaces = this.#deps.getLifecycle().spacesFor(beforeKey.envId);
    const beforeTarget = resolvePreviewTarget(this.#targetEnvSnapshot(beforeKey.envId, spaces), purpose, {
      expectedSpace: req.expectedSpace,
      expectedKey: req.expectedKey,
    });
    if (beforeTarget.status === 'absent') {
      return {
        envId: beforeKey.envId,
        space: beforeTarget.spaceId ?? space,
        capturedAt: Date.now(),
        purpose,
        targetAbsentReason: beforeTarget.reason,
        error: beforeTarget.reason,
      };
    }
    if (!isSamePageKey(beforeKey, beforeTarget.key)) {
      return {
        envId: beforeKey.envId,
        space: beforeTarget.key.spaceId,
        tabId: beforeTarget.key.tabId,
        documentVersion: beforeTarget.key.documentVersion,
        actualKey: beforeTarget.key,
        capturedAt: Date.now(),
        purpose,
        error: 'TARGET_CHANGED',
      };
    }
    const mgr = spaces?.[space];
    const tab = mgr
      ? typeof mgr.peekTab === 'function'
        ? mgr.peekTab(beforeKey.tabId)
        : mgr.activeId === beforeKey.tabId
          ? mgr.peekActive()
          : undefined
      : undefined;
    const wc = tab?.webContents;
    if (!wc || wc.isDestroyed()) {
      return {
        envId: beforeKey.envId,
        space,
        tabId: beforeKey.tabId,
        documentVersion: beforeKey.documentVersion,
        actualKey: beforeKey,
        capturedAt: Date.now(),
        purpose,
        targetAbsentReason: 'target-destroyed',
        error: 'no active webContents',
      };
    }
    if (ctx.isAbandoned() || ctx.signal.aborted || !this.#previewQueue.surfaceVisible) {
      return {
        envId: beforeKey.envId,
        space,
        tabId: beforeKey.tabId,
        documentVersion: beforeKey.documentVersion,
        actualKey: beforeKey,
        capturedAt: Date.now(),
        purpose,
        skippedReason: 'WINDOW_HIDDEN',
        error: 'WINDOW_HIDDEN',
      };
    }

    try {
      const image = await wc.capturePage(undefined, { stayHidden: true });
      const afterSpaces = this.#deps.getLifecycle().spacesFor(beforeKey.envId);
      const afterTarget = resolvePreviewTarget(this.#targetEnvSnapshot(beforeKey.envId, afterSpaces), purpose, {
        expectedSpace: req.expectedSpace,
        expectedKey: req.expectedKey,
      });
      if (afterTarget.status !== 'present' || !isSamePageKey(beforeKey, afterTarget.key)) {
        return {
          envId: beforeKey.envId,
          space,
          tabId: beforeKey.tabId,
          documentVersion: beforeKey.documentVersion,
          actualKey: afterTarget.status === 'present' ? afterTarget.key : beforeKey,
          capturedAt: Date.now(),
          purpose,
          error: 'TARGET_CHANGED',
        };
      }
      if (image.isEmpty()) {
        return {
          envId: beforeKey.envId,
          space,
          tabId: beforeKey.tabId,
          documentVersion: beforeKey.documentVersion,
          actualKey: beforeKey,
          title: afterTarget.title || wc.getTitle(),
          url: afterTarget.url || wc.getURL(),
          capturedAt: Date.now(),
          purpose,
          error: 'empty capture',
        };
      }
      const size = image.getSize();
      const resized = size.width > 480 ? image.resize({ width: 480 }) : image;
      return {
        envId: beforeKey.envId,
        space,
        dataUrl: resized.toDataURL(),
        capturedAt: Date.now(),
        tabId: beforeKey.tabId,
        documentVersion: beforeKey.documentVersion,
        actualKey: beforeKey,
        title: afterTarget.title || wc.getTitle(),
        url: afterTarget.url || wc.getURL(),
        purpose,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[view-coordinator] captureThumbnail failed', beforeKey.envId, message);
      return {
        envId: beforeKey.envId,
        space,
        tabId: beforeKey.tabId,
        documentVersion: beforeKey.documentVersion,
        actualKey: beforeKey,
        capturedAt: Date.now(),
        purpose,
        error: message,
      };
    }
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
    this.#previewQueue.dispose();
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
    this.#pageOps.findInPage(id, space, text, options);
  }

  stopFindInPage(id: string, space: SpaceId): void {
    this.#pageOps.stopFindInPage(id, space);
  }

  setZoom(id: string, space: SpaceId, mode: 'in' | 'out' | 'reset' | number): { factor: number } {
    return this.#pageOps.setZoom(id, space, mode);
  }

  getZoom(id: string, space: SpaceId): { factor: number } {
    return this.#pageOps.getZoom(id, space);
  }

  applyOriginZoom(id: string, tab: Tab, url: string): void {
    this.#pageOps.applyOriginZoom(id, tab, url);
  }

  setViewportPreset(id: string, space: SpaceId, preset: ViewportPresetId): Promise<{ preset: ViewportPresetId }> {
    return this.#pageOps.setViewportPreset(id, space, preset);
  }

  clearEnvPresets(id: string): void {
    this.#pageOps.clearEnvPresets(id);
  }

  getViewportPreset(id: string, space: SpaceId): { preset: ViewportPresetId } {
    return this.#pageOps.getViewportPreset(id, space);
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
      this.#pageOps.setDefaultViewport(options.defaultViewport);
      if (this.#selected) this.reapplySplitBounds(this.#selected);
    }
    if (typeof options.pageBorderRadius === 'boolean') {
      this.#layers.setPageRadius(options.pageBorderRadius ? 8 : 0);
    }
  }

  downloads(id?: string): DownloadItemInfo[] {
    return this.#pageOps.downloads(id);
  }

  revealDownload(downloadId: string): void {
    this.#pageOps.revealDownload(downloadId);
  }

  printPage(id: string, space: SpaceId): void {
    this.#pageOps.printPage(id, space);
  }

  savePageAs(id: string, space: SpaceId): Promise<{ saved: boolean; path?: string }> {
    return this.#pageOps.savePageAs(id, space);
  }

  async handlePageContextMenu(id: string, space: SpaceId, tab: Tab, params: Electron.ContextMenuParams): Promise<void> {
    await this.#pageOps.handlePageContextMenu(id, space, tab, params);
  }

  focusWindow(): { x: number; y: number; width: number; height: number } {
    return this.#window.getBounds();
  }

  hideWindow(): void {
    this.#window.hide();
    this.#previewQueue.setSurfaceState({ visible: false });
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
    this.#previewQueue.setSurfaceState({
      visible: !this.#window.isDestroyed() && this.#window.isVisible(),
      minimized:
        !this.#window.isDestroyed() && typeof this.#window.isMinimized === 'function'
          ? this.#window.isMinimized()
          : false,
    });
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
    this.#deps.onPagePrefsChanged?.(this.#selected);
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
