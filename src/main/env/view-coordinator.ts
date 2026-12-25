import type { BrowserWindow, Session, WebContents, WebContentsView } from 'electron';
import type { X509Certificate } from 'node:crypto';
import type { BrowserController } from '../browser/controller.ts';
import type { EnvPending } from '../browser/pending.ts';
import { redactUrl } from '../../shared/redact.ts';
import { nextViewTransition } from '../environment-view-state.ts';
import type { Store } from '../store.ts';
import type { Tab, TabListItem, TabManager } from '../tabs.ts';
import type { BackgroundHostLike } from '../ui/background-host.ts';
import { WindowLayerManager } from '../ui/layer-manager.ts';
import {
  canEnterSpaceSplit,
  resolveShieldBounds,
  resolveSpaceContainer,
  shouldClearPageSecondaryOnStop,
} from '../ui/layer-order.ts';
import { isDockedDevToolsMode } from '../../shared/devtools-layout.ts';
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
import type { SimulatedPageLayout } from '../../shared/viewport-presets.ts';
import { PageOps } from './page-ops.ts';
import type { PreviewCaptureQueue, WindowSurfaceTargetLike } from './preview-capture-queue.ts';
import type { EnvSessionFactory } from './session-factory.ts';
import { SPACE_IDS, type EnvironmentSpaces, type EnvLifecycle } from './lifecycle.ts';
import type { LeaseCoordinator, TabManagerLike } from './lease-coordinator.ts';
import { ViewFocusDevTools } from './view-focus-devtools.ts';
import {
  SPLIT_PANE_HEADER_HEIGHT,
  computeBaselineViewportFromSplit,
  computeDefaultSplitRects,
  computeFallbackPageContainer,
  computeLayoutForContainer,
  normalizeSplitRects,
} from './view-layout-engine.ts';
import {
  buildViewLayoutSnapshot,
  createDefaultDockViewFactory,
  createDefaultSplitterViewFactory,
  createLazyBackgroundHost,
  createRuntimeBrowserController,
  createWindowSurfaceTarget,
  getElectronModule,
} from './view-runtime-host.ts';
import { ViewTabOps } from './view-tab-ops.ts';
import { ViewThumbnailService } from './view-thumbnail-service.ts';

export { SPLIT_PANE_HEADER_HEIGHT };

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
 * 负责 `select` / `selectSpace`、`WindowLayerManager` 7 层槽位单源调和与对外门面。
 * 标签 CRUD/控制器接线/`snapshotTarget` 委托 `ViewTabOps`，几何计算委托 `view-layout-engine.ts`，
 * 缩略图抓拍委托 `ViewThumbnailService`，焦点/DevTools 委托 `ViewFocusDevTools`，页面级操作委托 `PageOps`。
 */
export class EnvViewCoordinator {
  #deps: ViewCoordinatorDeps;
  #window: BrowserWindow;
  #layers: WindowLayerManager;
  #backgroundHost: BackgroundHostLike;
  #focusDevTools: ViewFocusDevTools;
  #pageOps: PageOps;
  #tabOps: ViewTabOps;
  #thumbnails: ViewThumbnailService;
  #selected?: string;
  #layoutMode: SpaceLayoutMode = 'single';
  #splitRects?: SplitViewportRects;
  #reconciling = false;

  constructor(deps: ViewCoordinatorDeps) {
    this.#deps = deps;
    this.#window = deps.window;
    this.#layers = deps.layers ?? new WindowLayerManager(deps.window);
    this.#backgroundHost = deps.backgroundHost ?? createLazyBackgroundHost();
    const el = getElectronModule();
    const createDockView = deps.createDockView ?? createDefaultDockViewFactory();
    const createSplitterView = deps.createSplitterView ?? createDefaultSplitterViewFactory();

    this.#focusDevTools = new ViewFocusDevTools({
      window: deps.window,
      layers: this.#layers,
      ipcMain: el?.ipcMain,
      getAllDisplays: el?.screen
        ? () => el.screen.getAllDisplays().map((d) => ({ bounds: d.bounds, workArea: d.workArea }))
        : undefined,
      createDockView,
      createSplitterView,
      getSelected: () => this.#selected,
      getLayoutMode: () => this.#layoutMode,
      isSpaceSplit: (id) => this.isSpaceSplit(id),
      getSpacesFor: (id) => this.#deps.getLifecycle().spacesFor(id),
      getSpaceManager: (id, space) => this.#deps.getLifecycle().spaceManager(id, space),
      getActiveSpace: (id) => this.#deps.getLifecycle().activeSpaceOf(id),
      isAgentControlling: (id) => this.#deps.getLeases().isAgentControlling(id),
      onAfterDevToolsChange: () => {
        if (this.#selected) this.#syncSplitBounds(this.#selected);
        this.#deps.onPagePrefsChanged?.(this.#selected);
        this.#deps.onChange();
      },
      onLayoutChanged: () => {
        if (this.#selected) this.#syncSplitBounds(this.#selected, { syncEmulation: false });
      },
      onSizeCommitted: (mode, size) => {
        if (this.#selected) this.#syncSplitBounds(this.#selected);
        this.#deps.onDevToolsSizeCommitted?.(mode, size);
      },
      onPluginShortcutInput: deps.onPluginShortcutInput,
      onExitSplit: () => {
        this.setSpaceLayoutMode('single');
      },
      onSelectEnv: (id, space) => this.select(id, space),
      onSelectSpace: (id, space) => this.selectSpace(id, space),
    });

    this.#tabOps = new ViewTabOps({
      window: deps.window,
      layers: this.#layers,
      backgroundHost: this.#backgroundHost,
      store: deps.store,
      sessions: deps.sessions,
      getLifecycle: deps.getLifecycle,
      getLeases: deps.getLeases,
      getSelected: () => this.#selected,
      getLayoutMode: () => this.#layoutMode,
      getBoundsFor: (id, space) => this.#layoutFor(id, space).bounds,
      onChange: () => this.#deps.onChange(),
      onAfterTabChange: (id) => this.#afterTabChange(id),
      onReconcileDisplay: (id) => this.#reconcileDisplay(id),
      onApplyOriginZoom: (id, tab, url) => this.applyOriginZoom(id, tab, url),
      onContextMenu: (id, space, tab, params) => {
        void this.handlePageContextMenu(id, space, tab, params);
      },
      onTargetUrl: deps.onTargetUrl,
      onFindResult: deps.onFindResult,
      onPluginShortcutInput: deps.onPluginShortcutInput,
      onTabDestroyed: (tabId) => this.#focusDevTools.host.closeForTab(tabId),
      emitBusEvent: deps.emitBusEvent,
      createBrowserController: (wc, ctx) =>
        this.#deps.createBrowserController
          ? this.#deps.createBrowserController(wc, ctx)
          : createRuntimeBrowserController(wc, ctx),
    });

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
          (await getElectronModule()?.dialog?.showSaveDialog(this.#window, options)) ?? { canceled: true },
        writeClipboardText: (text) => {
          void getElectronModule()?.clipboard?.writeText(text);
        },
        showItemInFolder: (filePath) => getElectronModule()?.shell?.showItemInFolder(filePath),
        popupNativeMenu: async (items) => {
          const popup = this.#deps.popupNativeMenu ?? (await import('../ui/native-menu.ts')).popupNativeMenu;
          return popup(this.#window, items);
        },
      },
    });

    this.#thumbnails = new ViewThumbnailService({
      getSpacesFor: (id) => this.#deps.getLifecycle().spacesFor(id),
      getAllSpacesEntries: () => this.#deps.getLifecycle().allSpacesEntries(),
      isAgentControlling: (id) => this.#deps.getLeases().isAgentControlling(id),
      onSurfaceStateChange: deps.onSurfaceStateChange,
      captureThumbnailTimeoutMs: deps.captureThumbnailTimeoutMs,
      previewQueue: deps.previewQueue,
      windowTarget: createWindowSurfaceTarget(this.#window),
      attachWindowOnInit: typeof this.#window.on === 'function',
    });
  }

  get layers(): WindowLayerManager {
    return this.#layers;
  }
  get pageOps(): PageOps {
    return this.#pageOps;
  }
  get previewQueue(): PreviewCaptureQueue {
    return this.#thumbnails.queue;
  }
  windowSurfaceState(): WindowSurfaceState {
    return this.#thumbnails.windowSurfaceState();
  }
  attachSurfaceWindow(win: WindowSurfaceTargetLike, options?: { startHidden?: boolean }): () => void {
    return this.#thumbnails.attachSurfaceWindow(win, options);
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
  pageBounds(): ViewportRect {
    return this.#selected ? this.#layoutFor(this.#selected).bounds : this.#splitPageContainer();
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
    this.#thumbnails.clearEnv(id);
    this.#detachBothSpaces(id);
    if (this.#selected === id) {
      this.#deps.onTargetUrl?.({ envId: id, url: '' });
      this.#setLayoutMode('single');
    }
  }

  // ── 标签、导航与快照（委托 ViewTabOps / PageOps） ───────────────────
  createSpaceManager(
    id: string,
    space: SpaceId,
    ses: Session,
    trustedCa: X509Certificate | (() => X509Certificate | undefined) | undefined,
    pending: EnvPending,
  ): TabManager {
    return this.#tabOps.createSpaceManager(id, space, ses, trustedCa, pending);
  }
  controllerFor(id: string, ref?: TabRef, space: SpaceId = 'agent'): BrowserController {
    return this.#tabOps.controllerFor(id, ref, space);
  }
  tabsOf(id: string, space?: SpaceId): TabListItem[] {
    return this.#tabOps.tabsOf(id, space);
  }
  newTab(
    id: string,
    url?: string,
    options?: { activate?: boolean; openedBy?: 'human' | 'agent' | 'popup' },
    space?: SpaceId,
  ): TabListItem {
    return this.#tabOps.newTab(id, url, options, space);
  }
  muteTab(id: string, space: SpaceId, ref: TabRef, muted: boolean): TabListItem {
    return this.#tabOps.muteTab(id, space, ref, muted);
  }
  sleepTab(id: string, space: SpaceId, ref: TabRef): boolean {
    return this.#tabOps.sleepTab(id, space, ref);
  }
  reorderTab(id: string, space: SpaceId, from: number, to: number): TabListItem[] {
    return this.#tabOps.reorderTab(id, space, from, to);
  }
  closeTabs(id: string, space: SpaceId, ref: TabRef, mode: 'others' | 'right'): void {
    this.#tabOps.closeTabs(id, space, ref, mode);
  }
  closeAgentTabs(id: string, space: SpaceId): number {
    return this.#tabOps.closeAgentTabs(id, space);
  }
  reopenTab(id: string, space?: SpaceId): TabListItem {
    return this.#tabOps.reopenTab(id, space);
  }
  selectTab(id: string, space: SpaceId, ref: TabRef): TabListItem {
    return this.#tabOps.selectTab(id, space, ref);
  }
  closeTab(id: string, space: SpaceId, ref: TabRef): void {
    this.#tabOps.closeTab(id, space, ref);
  }
  snapshotTarget(id: string, space: SpaceId, options?: SnapshotRequestOptions): Promise<VersionedSnapshotResult> {
    return this.#tabOps.snapshotTarget(id, space, options);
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
  reloadTab(
    id: string,
    space: SpaceId,
    ref: TabRef,
    options?: { hard?: boolean; expectedDocumentVersion?: number },
  ): Promise<TabListItem> {
    return this.#pageOps.reloadTab(id, space, ref, options);
  }

  // ── 视图切换、窗口与 DevTools ──────────────────────────────────────
  /** 只切「当前显示哪个 Space」，不等于获取控制权；双面态下切换单空间会自动退出双面并清理 `'pageSecondary'`。 */
  selectSpace(id: string, space: SpaceId): void {
    const spaces = this.#deps.getLifecycle().spacesFor(id);
    if (!spaces) throw Object.assign(new Error(`environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
    if (!SPACE_IDS.includes(space))
      throw Object.assign(new Error(`unknown space ${String(space)}`), { code: 'BAD_REQUEST' });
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
    const devToolsState = this.#focusDevTools.host.state();
    const splitActiveTabIds = spaces
      ? [spaces.person.activeId, spaces.agent.activeId].filter((tabId): tabId is string => Boolean(tabId))
      : [];
    const devToolsDocked =
      Boolean(devToolsState.open && isDockedDevToolsMode(devToolsState.dock)) ||
      this.#focusDevTools.host.hasDockedOpenForTabs(splitActiveTabIds);
    const resolvedNext: SpaceLayoutMode =
      next === 'split' && !canEnterSpaceSplit({ selectedEnvId: selectedId, hasSpaces: Boolean(spaces), devToolsDocked })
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
    if (selectedId) this.#reconcileDisplay(selectedId, { exitedSplit });
    this.#deps.onChange();
    return { mode: this.#layoutMode };
  }

  /** 更新双面同屏左右槽位矩形，同步维护基线视口一致性，并仅将 InputShield 定位在右侧 Agent 槽位。 */
  setSplitViewport(rects: SplitViewportRects): void {
    const normalized = normalizeSplitRects(rects);
    if (!normalized) return;
    this.#splitRects = normalized;
    if (this.#layoutMode === 'split' || !this.#layers.isViewportReady()) {
      const baseline = computeBaselineViewportFromSplit(normalized);
      this.#layers.setViewport(baseline);
      this.#focusDevTools.host.setViewport(baseline);
      for (const [envId, spaces] of this.#deps.getLifecycle().allSpacesEntries()) {
        if (envId === this.#selected && this.#layoutMode === 'split') continue;
        for (const space of SPACE_IDS)
          spaces[space].setViewport(this.#layoutForContainer(envId, space, baseline).bounds);
      }
    }
    if (this.#layoutMode !== 'split' || !this.#selected) return;
    this.#syncSplitBounds(this.#selected, { syncVisibility: true });
  }

  setVisiblePreviewKeys(keys: ReadonlyArray<PageKey>): void {
    this.#thumbnails.setVisibleKeys(keys);
  }
  clearVisiblePreviewKeys(): void {
    this.#thumbnails.clearVisibleKeysFilter();
  }
  captureThumbnails(
    requests?: ReadonlyArray<string | PreviewRequest>,
    options?: { mode?: PreviewCaptureMode },
  ): Promise<EnvironmentThumbnailItem[]> {
    return this.#thumbnails.captureThumbnails(requests, options);
  }

  /** 选中不等于获得写权限：只负责把该环境的当前标签放进右侧区域。 */
  select(id: string, space?: SpaceId): void {
    const spaces = this.#deps.getLifecycle().spacesFor(id);
    if (spaces && space && SPACE_IDS.includes(space) && spaces.active !== space) {
      if (this.#selected === id) this.#detachBothSpaces(id);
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
    this.#reconcileDisplay(id, { detachFirst: attachTarget && Boolean(target) && this.#layoutMode === 'split' });
    this.#deps.onChange();
  }

  setViewport(viewport: ViewportRect): void {
    if (viewport.width <= 0 || viewport.height <= 0) return;
    if (this.#layoutMode !== 'split') this.#splitRects = undefined;
    this.#layers.setViewport(viewport);
    this.#focusDevTools.host.setViewport(viewport);
    const split = this.#focusDevTools.host.computeSplitBounds();
    // 同步全部运行中环境的双 Space 视口，确保后台/非激活 Space attachBelow 绝不回退到 0,0,800,600
    for (const [envId, spaces] of this.#deps.getLifecycle().allSpacesEntries()) {
      if (envId === this.#selected && this.#layoutMode === 'split') continue;
      for (const space of SPACE_IDS)
        spaces[space].setViewport(this.#layoutForContainer(envId, space, split.page).bounds);
    }
    if (this.#selected) this.#syncSplitBounds(this.#selected, { syncVisibility: true });
    this.#focusDevTools.host.syncVisibility();
  }

  setViewVisible(visible: boolean): void {
    this.#layers.setViewVisible(visible);
    if (this.#selected) {
      if (this.#layoutMode === 'split') {
        const spaces = this.#deps.getLifecycle().spacesFor(this.#selected);
        if (spaces) for (const space of SPACE_IDS) spaces[space].setViewVisible(visible);
      } else {
        this.#deps.getLifecycle().spaceManager(this.#selected)?.setViewVisible(visible);
      }
      this.#deps.getLeases().setShieldVisible(this.#selected, visible);
    }
    this.#focusDevTools.host.syncVisibility();
  }

  reapplySplitBounds(id: string, options: { syncEmulation?: boolean } = {}): void {
    this.#syncSplitBounds(id, options);
  }
  closeEnvDevTools(spaces: EnvironmentSpaces): void {
    this.#focusDevTools.closeEnvDevTools(spaces);
  }
  destroyAllDevTools(): void {
    this.#thumbnails.dispose();
    this.#focusDevTools.dispose();
    this.#backgroundHost.destroy();
  }
  openDevTools(id: string, space: SpaceId = 'agent', dock?: DevToolsDockMode): void {
    this.#focusDevTools.openDevTools(id, space, dock, () => this.reapplySplitBounds(id));
  }
  closeDevTools(id: string, space: SpaceId = 'agent'): void {
    this.#focusDevTools.closeDevTools(id, space, () => this.reapplySplitBounds(id));
  }
  inspectAt(id: string, space: SpaceId, x: number, y: number): void {
    this.#focusDevTools.inspectAt(id, space, x, y, () => this.reapplySplitBounds(id));
  }
  setDevToolsDock(dock: DevToolsDockMode, size?: number): void {
    const selected = this.#selected;
    this.#focusDevTools.setDevToolsDock(dock, size, () => {
      if (selected) this.reapplySplitBounds(selected);
    });
  }
  setDevToolsTheme(theme: 'dark' | 'light'): void {
    this.#focusDevTools.host.setTheme(theme);
  }
  getDevToolsState(): { open: boolean; dock: DevToolsDockMode; size: number } {
    return this.#focusDevTools.host.state();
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
    if (options.dock) this.#focusDevTools.host.setDefaultDock(options.dock);
    if (options.devtoolsRightSize !== undefined || options.devtoolsBottomSize !== undefined) {
      this.#focusDevTools.host.setDefaultSizes({
        right: options.devtoolsRightSize,
        bottom: options.devtoolsBottomSize,
      });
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
    this.#thumbnails.setSurfaceState({ visible: false });
    if (process.platform === 'darwin') getElectronModule()?.app?.dock?.hide();
    this.#focusDevTools.syncHiddenFocus();
    this.#deps.onChange();
  }
  showWindow(focus = false): void {
    this.#focusDevTools.ensureOnScreen();
    if (focus) {
      if (process.platform === 'darwin') void getElectronModule()?.app?.dock?.show();
      this.#window.show();
      this.#window.focus();
      this.focusDisplayedPage(undefined, { forceRealFocus: true });
    } else {
      this.#window.showInactive();
      this.#window.blur();
    }
    this.#thumbnails.setSurfaceState({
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
    if (!this.#selected) return;
    this.restoreDisplayedFocus(this.#deps.getLifecycle().spaceManager(this.#selected), options);
  }
  restoreDisplayedFocus(tabs: TabManagerLike | undefined, options?: { forceRealFocus?: boolean }): void {
    this.#focusDevTools.restoreDisplayedFocus(tabs, options);
  }
  focusForInput(id: string, space: SpaceId = 'agent'): Promise<void> {
    return this.#focusDevTools.focusForInput(id, space);
  }
  ensureRenderFocus(id: string, space: SpaceId = 'agent'): Promise<void> {
    return this.#focusDevTools.ensureRenderFocus(id, space);
  }
  evalInRenderer<T = unknown>(script: string): Promise<T> {
    return this.#window.webContents.executeJavaScript(script, true) as Promise<T>;
  }
  sendShortcut(shortcut: BrowserShortcut): void {
    if (shortcut === 'focusAddress' && !this.#window.isDestroyed()) this.#window.webContents.focus();
    this.#window.webContents.send('browser:shortcut', shortcut);
  }

  layout() {
    const lifecycle = this.#deps.getLifecycle();
    const leases = this.#deps.getLeases();
    const tabs = this.#selected ? lifecycle.spaceManager(this.#selected) : undefined;
    const owner: ControlOwner = this.#selected ? (leases.rawLease(this.#selected)?.owner ?? 'none') : 'none';
    return buildViewLayoutSnapshot({
      window: this.#window,
      viewport: this.#layers.viewport(),
      selected: this.#selected,
      entries: lifecycle.allSpacesEntries(),
      activeSpace: this.#selected ? lifecycle.activeSpaceOf(this.#selected) : undefined,
      viewBounds: tabs?.peekActive()?.view.getBounds(),
      viewVisible: tabs?.viewVisible ?? true,
      devToolsOpen: this.#focusDevTools.host.isOpen() || (tabs?.devToolsOpen ?? false),
      telemetryWrite: this.#deps.sessions.telemetryWriteStats,
      maxRunning: lifecycle.maxRunning,
      shieldAttached: this.#selected ? leases.shieldAttached(this.#selected) : false,
      owner,
      selectedShowing: Boolean(tabs?.showing),
    });
  }

  // ── 内部槽位调和 ───────────────────────────────────────────────────
  #splitPageContainer(): ViewportRect {
    if (!this.#layers.isViewportReady()) {
      const [winW, winH] = this.#window.isDestroyed() ? [1440, 920] : this.#window.getContentSize();
      return computeFallbackPageContainer(winW, winH);
    }
    return this.#focusDevTools.host.computeSplitBounds().page;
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
    return computeLayoutForContainer(container, this.getViewportPreset(id, space).preset);
  }
  #layoutFor(id: string, space?: SpaceId): SimulatedPageLayout {
    const targetSpace = space ?? this.#deps.getLifecycle().activeSpaceOf(id);
    return this.#layoutForContainer(id, targetSpace, this.#spaceContainer(id, targetSpace));
  }
  #syncControllerViewport(id: string, space: SpaceId, layout: SimulatedPageLayout): void {
    const controller = this.#deps.getLifecycle().spaceManager(id, space)?.peekController();
    if (!controller) return;
    void controller.setViewportPreset(layout.preset, layout.scale).catch((err) => {
      console.warn(
        '[view-coordinator] syncControllerViewport failed:',
        err instanceof Error ? err.message : String(err),
      );
    });
  }
  #setLayoutMode(next: SpaceLayoutMode): void {
    if (this.#layoutMode === next) return;
    this.#layoutMode = next;
    this.#deps.onSpaceLayoutModeChange?.(next);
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
        this.#focusDevTools.host.activateTab(undefined);
        if (this.#layers.slotView('pageSecondary') !== undefined) this.#layers.setSlot('pageSecondary', undefined);
        return { exitedSplit: wasSplit };
      }

      const splitActiveTabIds = [spaces.person.activeId, spaces.agent.activeId].filter((tabId): tabId is string =>
        Boolean(tabId),
      );
      let detachFirst = Boolean(options.detachFirst);
      let exitedSplit = Boolean(options.exitedSplit);

      // 入口统一守卫：双面态下任一活跃标签存在停靠 DevTools 时自动退回 single，并将 spaces.active 对齐到停靠空间
      if (this.#layoutMode === 'split' && this.#focusDevTools.host.hasDockedOpenForTabs(splitActiveTabIds)) {
        const currentTabId = spaces[spaces.active].activeId;
        if (!currentTabId || !this.#focusDevTools.host.isDockedOpen(currentTabId)) {
          const dockedSpace = SPACE_IDS.find((s) => {
            const tabId = spaces[s].activeId;
            return Boolean(tabId && this.#focusDevTools.host.isDockedOpen(tabId));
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
      if (this.#layoutMode === 'split') {
        this.#mountSplitSpaces(id, spaces, splitActiveTabIds);
        return { exitedSplit: false };
      }
      this.#mountSingleSpace(id, spaces, exitedSplit);
      return { exitedSplit };
    } finally {
      this.#reconciling = false;
    }
  }

  #mountSplitSpaces(id: string, spaces: EnvironmentSpaces, splitActiveTabIds: string[]): void {
    const visible = this.#layers.viewVisible();
    this.#focusDevTools.host.syncSplitActiveTab(splitActiveTabIds);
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
      if (this.#layers.slotView('pageSecondary') !== undefined) this.#layers.setSlot('pageSecondary', undefined);
    }
    this.#deps.getLeases().syncShield(id, { createIfMissing: true });
    this.#deps.getLeases().repositionShield(id, this.shieldBounds(id));
    this.#focusDevTools.syncDisplayedVisibilityFocus();
  }

  #mountSingleSpace(id: string, spaces: EnvironmentSpaces, exitedSplit: boolean): void {
    if (this.#layers.slotView('pageSecondary') !== undefined) this.#layers.setSlot('pageSecondary', undefined);
    const activeSpace = spaces.active;
    const inactiveSpace: SpaceId = activeSpace === 'person' ? 'agent' : 'person';
    if (exitedSplit) this.#resetSpaceToSingleViewport(id, inactiveSpace);
    const activeTarget = spaces[activeSpace];
    this.#focusDevTools.host.activateTab(activeTarget.activeId);
    const layout = this.#layoutFor(id, activeSpace);
    activeTarget.setViewport(layout.bounds);
    activeTarget.setViewVisible(this.#layers.viewVisible());
    activeTarget.attach('page');
    this.#syncControllerViewport(id, activeSpace, layout);
    this.#focusDevTools.host.syncVisibility();
    this.#deps.getLeases().syncShield(id, { createIfMissing: true });
    this.#focusDevTools.syncDisplayedVisibilityFocus();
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

    const split = this.#focusDevTools.host.computeSplitBounds();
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
  #afterTabChange(id: string): void {
    if (this.#selected === id) this.#reconcileDisplay(id);
    this.#deps.onChange();
  }
  #defaultSplitRects(): SplitViewportRects {
    return computeDefaultSplitRects(this.#splitPageContainer());
  }
  #detachBothSpaces(id: string): void {
    const spaces = this.#deps.getLifecycle().spacesFor(id);
    if (spaces) for (const space of SPACE_IDS) spaces[space].detach();
    // 仅允许当前选中环境清理全局 'pageSecondary' 槽，绝不误摘前台正在显示的他环境 Agent 视图
    if (
      shouldClearPageSecondaryOnStop({ stoppedEnvId: id, selectedEnvId: this.#selected }) &&
      this.#layers.slotView('pageSecondary') !== undefined
    ) {
      this.#layers.setSlot('pageSecondary', undefined);
    }
  }
  #detachSelected(): void {
    if (!this.#selected) return;
    const prevId = this.#selected;
    const wasSplit = this.#layoutMode === 'split';
    this.#focusDevTools.host.activateTab(undefined);
    this.#detachBothSpaces(prevId);
    if (wasSplit) for (const space of SPACE_IDS) this.#resetSpaceToSingleViewport(prevId, space);
    this.#deps.getLeases().detachShieldOnly(prevId);
  }
}
