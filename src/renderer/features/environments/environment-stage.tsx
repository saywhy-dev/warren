import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { hostEnvApi } from '@/lib/host-bridge';
import { EnvironmentAddressBar } from './environment-address-bar';
import { StageAgentControlBar, StageDemoBanner, StageHumanTakeoverBar } from './stage-banners';
import { executeStagePageAction, reportStageIpcError } from './stage-ipc-actions';
import { getAgentExpectedKey, PanelExclusivityNoticeBar } from './stage-overlays';
import { StageViewportChrome } from './stage-viewport-chrome';
import { useStageLayout } from './use-stage-layout';
import { useStageShortcuts } from './use-stage-shortcuts';
import { useStageSyncEffects } from './use-stage-sync-effects';
import type {
  PluginInspectorTab,
  PluginPopoverSurface,
  PluginRailPage,
  PluginStatusBadge,
} from '@/lib/plugin-sdk-types';
import { environmentActions, useEnvironmentState, type OnboardingDemoResult } from '@/state/environment-store';
import { usePluginState } from '@/state/plugin-store';
import { useTelemetryState } from '@/state/telemetry-store';
import {
  openPluginPage,
  setInspectorDock,
  setInspectorOpen,
  setInspectorTab,
  useNavigationState,
  type InspectorDockMode,
} from '@/state/navigation-store';
import {
  clampDevToolsSize,
  computeDevToolsSplitBounds,
  defaultDevToolsSize,
  isDockedDevToolsMode,
  type DockedDevToolsMode,
} from '@shared/devtools-layout';
import { computeSimulatedPageBounds } from '@shared/viewport-presets';
import type {
  ConsoleEntry,
  CookieSummary,
  DevToolsDockMode,
  Environment,
  EventRecord,
  NavigationAction,
  NavigationState,
  NetworkEntry,
  NetHit,
  NetRule,
  PageKey,
  SpaceId,
  SpaceLayoutMode,
  TabRef,
  VersionedSnapshotResult,
  ViewportRect,
} from '@shared/types';

interface Props {
  current?: Environment;
  events: EventRecord[];
  snapshot?: VersionedSnapshotResult | null;
  snapshotLoading: boolean;
  onRefreshSnapshot: (envId: string) => void;
  cookies?: CookieSummary[];
  cookiesLoading?: boolean;
  cookiesError?: string;
  onReadCookies: (envId: string) => void;
  consoleEntries: ConsoleEntry[];
  networkEntries: NetworkEntry[];
  netRules: NetRule[];
  netHits: NetHit[];
  onNetRuleToggle: (envId: string, ruleId: string, enabled: boolean) => void;
  stageRef: RefObject<HTMLDivElement | null>;
  personStageRef?: RefObject<HTMLDivElement | null>;
  agentStageRef?: RefObject<HTMLDivElement | null>;
  spaceLayoutMode?: SpaceLayoutMode;
  /** 当设置页/插件页/巡检墙覆盖舞台时置为 true，阻断被隐藏舞台的全局快捷键并收起浮窗。 */
  stageReplaced?: boolean;
  /** 与 `App` 一致：用于空态判定（避免 store 未同步时闪现错误空态）。 */
  ready?: boolean;
  environmentCount?: number;
  demoResult?: OnboardingDemoResult | null;
  loadError?: string | null;
  onRetryLoad?: () => void;
  /** 右侧检查器最大允许宽度（由顶层窗口宽度与左侧栏宽度共同计算，避免挤占中心舞台）。 */
  maxRightInspectorWidth?: number;
  /** 向顶层同步右侧检查器期望宽度（打开且右侧停靠时 > 0；收起/底部/最大化时为 0）。 */
  onRightInspectorWidthChange?: (width: number) => void;
  /** 通知顶层检查器是否处于最大化状态，以便隐藏底层原生 `WebContentsView`。 */
  onInspectorMaximizedChange?: (maximized: boolean) => void;
  /** 通知顶层原生 DevTools 是否处于主窗停靠态，用于调整 `stage-placeholder` 外框衬底。 */
  onDevToolsDockedChange?: (docked: boolean) => void;
  onExitSplit?: () => void;
  onRegisterOpenInspector?: (fn: ((tab?: string, targetEnvId?: string) => void) | null) => void;
  onStart: (envId: string) => void;
  onStartAndNavigate: (envId: string, space: SpaceId, url: string) => void;
  onTabSelect: (envId: string, space: SpaceId, ref: TabRef) => void;
  onTabClose: (envId: string, space: SpaceId, tabId: string) => void;
  onTabCreate: (envId: string, space: SpaceId) => void;
  onTabReopen: (envId: string, space: SpaceId) => void;
  onTakeover?: (envId: string, options?: { expectedKey?: Partial<PageKey> }) => void;
  onRelease?: (envId: string) => void;
  onFinishSession?: (envId: string) => void;
  onApproveControl?: (envId: string) => void;
  onRejectControl?: (envId: string) => void;
  onSelectSpace?: (envId: string, space: SpaceId) => void;
  onCleanupDemo?: (envId: string) => void;
  onDismissDemo?: () => void;
  isPinned?: boolean;
  onTogglePin?: (envId: string, pinned: boolean, name?: string) => void;
  nav?: NavigationState;
  onNavigate: (action: NavigationAction) => void;
  pluginTabs?: PluginInspectorTab[];
  pluginPopovers?: PluginPopoverSurface[];
  pluginStatusBadges?: PluginStatusBadge[];
  pluginRailPages?: PluginRailPage[];
}

const INSPECTOR_TABS = ['events', 'snapshot', 'console', 'network', 'rules', 'storage'] as const;

function deriveStageTarget(current: Environment | undefined, spaceLayoutMode: SpaceLayoutMode, nav?: NavigationState) {
  const running = current?.status === 'running';
  const rawActiveSpaceId: SpaceId = current?.activeSpaceId ?? 'agent';
  const splitActive = Boolean(running && spaceLayoutMode === 'split');
  // 双面同屏时顶栏/地址栏默认锚定「我的空间」，避免 Agent 托管锁死左侧人工操作
  const activeSpaceId: SpaceId = splitActive ? 'person' : rawActiveSpaceId;
  const activeSpace = (current?.spaces ?? []).find((space) => space.id === activeSpaceId);
  const agentSpace = (current?.spaces ?? []).find((space) => space.id === 'agent');
  const isHumanTakeover = Boolean(
    current &&
    (current.controlSummary?.state === 'human-takeover' || current.owner === 'human' || agentSpace?.owner === 'human'),
  );
  // 双面态右侧分屏面板头已提供「交还给 Agent」按钮，隐藏顶部重复接管条
  const humanTakenOver = Boolean(running && !splitActive && rawActiveSpaceId === 'agent' && isHumanTakeover);
  const tabs = activeSpace?.tabs ?? (activeSpaceId === rawActiveSpaceId ? current?.tabs : undefined) ?? [];
  const activeTabId =
    activeSpace?.activeTabId ?? (activeSpaceId === rawActiveSpaceId ? current?.activeTabId : undefined);
  const activeTab =
    activeSpace?.tabs.find((tab) => tab.id === activeTabId) ??
    (activeSpaceId === rawActiveSpaceId ? current?.tabs?.find((tab) => tab.id === activeTabId) : undefined) ??
    activeSpace?.tabs[0];
  const activeTabUrl =
    activeSpace?.tabs.find((tab) => tab.id === activeSpace.activeTabId)?.url || activeSpace?.tabs[0]?.url || '';
  const locked =
    activeSpaceId === 'agent' &&
    !isHumanTakeover &&
    (activeSpace?.owner === 'agent' || Boolean(activeSpace?.agentSession?.active ?? current?.agentSession?.active));
  return {
    running,
    rawActiveSpaceId,
    splitActive,
    activeSpaceId,
    humanTakenOver,
    tabs,
    activeTabId,
    activeTabDocumentVersion: activeTab?.documentVersion,
    currentUrl: nav?.url || (splitActive ? activeTabUrl : current?.currentUrl || activeTabUrl) || '',
    locked,
    canNavigate: Boolean(running) && !locked,
  };
}

function deriveStageMetrics(opts: {
  running: boolean;
  tabCount: number;
  stageSize: { width: number; height: number };
  devToolsState: { open: boolean; dock: DevToolsDockMode; size: number };
  bottomDevToolsHeight?: number;
  viewportPreset: string;
}) {
  const devToolsDocked =
    opts.running && opts.tabCount > 0 && opts.devToolsState.open && isDockedDevToolsMode(opts.devToolsState.dock);
  const stageViewport = { x: 0, y: 0, width: opts.stageSize.width, height: opts.stageSize.height };
  const effectiveDevToolsSize =
    opts.devToolsState.dock === 'bottom' && opts.bottomDevToolsHeight !== undefined
      ? opts.bottomDevToolsHeight
      : opts.devToolsState.size;
  const devToolsSplit =
    devToolsDocked && opts.stageSize.width > 0 && opts.stageSize.height > 0
      ? computeDevToolsSplitBounds({
          viewport: stageViewport,
          mode: opts.devToolsState.dock,
          size: effectiveDevToolsSize,
          docked: true,
        })
      : undefined;
  const splitPageRect = devToolsSplit?.page ?? stageViewport;
  const simLayout =
    opts.running &&
    opts.tabCount > 0 &&
    opts.stageSize.width > 0 &&
    opts.stageSize.height > 0 &&
    opts.viewportPreset !== 'auto'
      ? computeSimulatedPageBounds(
          splitPageRect,
          opts.viewportPreset as Parameters<typeof computeSimulatedPageBounds>[1],
        )
      : undefined;
  return { devToolsDocked, stageViewport, effectiveDevToolsSize, devToolsSplit, splitPageRect, simLayout };
}

function shouldShowAgentControlBar(opts: {
  hasCurrent: boolean;
  running: boolean;
  splitActive: boolean;
  humanTakenOver: boolean;
  controlSummary?: Environment['controlSummary'];
  activeSpaceId: SpaceId;
  showControlPill: boolean;
}): boolean {
  if (!opts.hasCurrent || !opts.running || opts.splitActive || opts.humanTakenOver) return false;
  const state = opts.controlSummary?.state;
  if (!state || state === 'idle') return false;
  // Agent 空间且底部灵动岛开启时，acting / locked-standby / waiting-next-step 已由灵动岛承担，仅保留必须场景
  return (
    state === 'awaiting-approval' ||
    state === 'inactive-warning' ||
    opts.activeSpaceId !== 'agent' ||
    !opts.showControlPill
  );
}

function resolveSnapshotError(
  telemetry: ReturnType<typeof useTelemetryState>,
  current: Environment | undefined,
  activeSpaceId: SpaceId,
  activeTabId?: string,
): string | undefined {
  if (!current || telemetry.envId !== current.id || telemetry.space !== activeSpaceId) return undefined;
  if (telemetry.activeTabId !== activeTabId || telemetry.snapshotLoading) return undefined;
  return telemetry.snapshotError;
}

export function EnvironmentStage({
  current,
  events,
  snapshot,
  snapshotLoading,
  onRefreshSnapshot,
  cookies,
  cookiesLoading,
  cookiesError,
  onReadCookies,
  consoleEntries,
  networkEntries,
  netRules,
  netHits,
  onNetRuleToggle,
  stageRef,
  personStageRef,
  agentStageRef,
  spaceLayoutMode = 'single',
  stageReplaced = false,
  ready,
  environmentCount,
  demoResult,
  loadError,
  onRetryLoad,
  maxRightInspectorWidth,
  onRightInspectorWidthChange,
  onInspectorMaximizedChange,
  onDevToolsDockedChange,
  onExitSplit,
  onRegisterOpenInspector,
  onStart,
  onStartAndNavigate,
  onTabSelect,
  onTabClose,
  onTabCreate,
  onTabReopen,
  onTakeover,
  onRelease,
  onFinishSession,
  onApproveControl,
  onRejectControl,
  onSelectSpace,
  onCleanupDemo,
  onDismissDemo,
  isPinned,
  onTogglePin,
  nav,
  onNavigate,
  pluginTabs = [],
  pluginPopovers = [],
  pluginStatusBadges = [],
  pluginRailPages = [],
}: Props) {
  const { error: storeLoadError, environments: storeEnvironments, activeDemoResult } = useEnvironmentState();
  const { settings } = usePluginState();
  const telemetry = useTelemetryState();
  const { inspectorOpen, inspectorTab, inspectorDock } = useNavigationState();
  const [inspectorMaximized, setInspectorMaximized] = useState(false);
  const [demoDiagnosticsOpen, setDemoDiagnosticsOpen] = useState(false);
  const [addressFocusToken, setAddressFocusToken] = useState(0);
  const [activePopoverKey, setActivePopoverKey] = useState<string | null>(null);
  const stageContainerRef = useRef<HTMLDivElement>(null);
  const stageReplacedRef = useRef(stageReplaced);
  const pluginAnchorsRef = useRef(new Map<string, HTMLElement>());
  useEffect(() => {
    stageReplacedRef.current = stageReplaced;
  }, [stageReplaced]);

  const registerPluginAnchor = useCallback((key: string, el: HTMLElement | null) => {
    if (el) pluginAnchorsRef.current.set(key, el);
    else pluginAnchorsRef.current.delete(key);
  }, []);
  const handleRetryLoad = useCallback(() => {
    if (onRetryLoad) onRetryLoad();
    else void environmentActions.retryLoad();
  }, [onRetryLoad]);

  const {
    running,
    rawActiveSpaceId,
    splitActive,
    activeSpaceId,
    humanTakenOver,
    tabs,
    activeTabId,
    activeTabDocumentVersion,
    currentUrl,
    locked,
    canNavigate,
  } = useMemo(() => deriveStageTarget(current, spaceLayoutMode, nav), [current, spaceLayoutMode, nav]);
  const effectiveReady = ready ?? true;
  const effectiveEnvCount = environmentCount ?? storeEnvironments.length;
  const effectiveDemoResult = demoResult ?? activeDemoResult;
  const effectiveLoadError = (loadError ?? storeLoadError) || undefined;
  const activeRunId = current?.runtime?.runId ?? undefined;
  const activeEnvId = current?.id;
  const activePageKey = useMemo(
    () =>
      activeEnvId && activeTabId
        ? {
            envId: activeEnvId,
            ...(activeRunId ? { runId: activeRunId } : {}),
            spaceId: activeSpaceId,
            tabId: activeTabId,
            documentVersion: activeTabDocumentVersion ?? 1,
          }
        : undefined,
    [activeEnvId, activeRunId, activeSpaceId, activeTabId, activeTabDocumentVersion],
  );
  const activeSnapshotError = resolveSnapshotError(telemetry, current, activeSpaceId, activeTabId);
  const inspectorTabIds = [...INSPECTOR_TABS, ...pluginTabs.map((tab) => `plugin:${tab.pluginId}:${tab.id}`)];
  const activeInspectorTab = inspectorTabIds.includes(inspectorTab) ? inspectorTab : 'events';

  const openPluginPopover = useCallback(
    (
      pluginId: string,
      surfaceId: string,
      anchorRect?: ViewportRect,
      options?: { toggle?: boolean; width?: number; height?: number },
    ) => {
      const key = `${pluginId}:${surfaceId}`;
      if (options?.toggle && activePopoverKey === key) {
        setActivePopoverKey(null);
        void hostEnvApi.closePopover('plugin-popover');
        return;
      }
      const surface = pluginPopovers.find((pop) => pop.pluginId === pluginId && pop.id === surfaceId);
      const anchorEl = pluginAnchorsRef.current.get(key);
      let resolvedAnchor = anchorRect;
      if (!resolvedAnchor && anchorEl) {
        const rect = anchorEl.getBoundingClientRect();
        resolvedAnchor = {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      }
      if (!resolvedAnchor) {
        const stageEl = splitActive ? (personStageRef?.current ?? agentStageRef?.current) : stageRef.current;
        const stageRect = stageEl?.getBoundingClientRect();
        resolvedAnchor = stageRect
          ? { x: Math.max(16, Math.round(stageRect.right - 24)), y: Math.round(stageRect.top), width: 1, height: 1 }
          : { x: 400, y: 76, width: 1, height: 1 };
      }
      setActivePopoverKey(key);
      void hostEnvApi.openPopover({
        id: 'plugin-popover',
        anchorRect: resolvedAnchor,
        size: { width: options?.width ?? surface?.width ?? 360, height: options?.height ?? surface?.height ?? 420 },
        placement: 'bottom-end',
        focusable: true,
        beyondWindow: true,
        props: {
          pluginId,
          surfaceId,
          environmentId: current?.id,
          space: activeSpaceId,
          url: currentUrl,
          ...(activeTabId ? { tabId: activeTabId } : {}),
          ...(activeTabDocumentVersion !== undefined ? { documentVersion: activeTabDocumentVersion } : {}),
          ...(activePageKey ? { pageKey: activePageKey } : {}),
          layoutMode: spaceLayoutMode,
        },
      });
    },
    [
      activePopoverKey,
      pluginPopovers,
      splitActive,
      personStageRef,
      agentStageRef,
      stageRef,
      current,
      activeSpaceId,
      currentUrl,
      activeTabId,
      activeTabDocumentVersion,
      activePageKey,
      spaceLayoutMode,
    ],
  );

  // Use a ref so layout & sync hooks stay decoupled without circular hook ordering
  const openInspectorTabRef = useRef<(pluginId: string, surfaceId: string) => void>(() => {});
  const stableOpenInspectorTab = useCallback(
    (pluginId: string, surfaceId: string) => openInspectorTabRef.current(pluginId, surfaceId),
    [],
  );

  const sync = useStageSyncEffects({
    currentId: current?.id,
    activeRunId: current?.runtime?.runId ?? undefined,
    running,
    stageReplaced,
    activeSpaceId,
    activeTabId,
    activeTabDocumentVersion,
    navUrl: nav?.url,
    currentUrl,
    spaceLayoutMode,
    activePopoverKey,
    setActivePopoverKey,
    openPluginPopover,
    openInspectorPluginTab: stableOpenInspectorTab,
  });
  const {
    pagePrefs: _pagePrefs,
    setPagePrefs,
    syncPagePrefs,
    hoverTarget,
    zoomFactor,
    viewportPreset,
    devToolsState,
    hasActiveDownload,
  } = sync;

  const layout = useStageLayout({
    stageRef,
    stageContainerRef,
    running,
    splitActive,
    inspectorOpen,
    inspectorDock,
    inspectorMaximized,
    devToolsState,
    maxRightInspectorWidth,
    onRightInspectorWidthChange,
    onInspectorMaximizedChange,
    onDevToolsDockedChange,
  });
  const {
    isBottomDock,
    stageSize,
    shouldExcludeRight,
    showExclusivityNotice,
    dismissExclusivityNotice,
    exclusivityNotice,
    bottomVerticalBudget,
    effectiveInspectorWidth,
    effectiveInspectorHeight,
    rightInspectorBudgetMax,
    setInspectorWidth,
    setInspectorHeight,
    persistInspectorWidth,
    persistInspectorHeight,
    computeMaxBottomInspectorHeight,
  } = layout;

  const closeConflictingDevTools = useCallback(
    (envId: string) => {
      void hostEnvApi
        .closeDevTools(envId, activeSpaceId)
        .then(() => void syncPagePrefs())
        .catch((err) => {
          console.warn('[warren] closeDevTools failed:', err instanceof Error ? err.message : String(err));
        });
      showExclusivityNotice('devtools');
    },
    [activeSpaceId, syncPagePrefs, showExclusivityNotice],
  );

  const handleInspectorDockChange = useCallback(
    (nextDock: InspectorDockMode) => {
      if (
        nextDock === 'right' &&
        inspectorOpen &&
        current &&
        running &&
        devToolsState.open &&
        shouldExcludeRight(devToolsState.dock, 'right')
      ) {
        closeConflictingDevTools(current.id);
      } else {
        dismissExclusivityNotice();
      }
      setInspectorDock(nextDock);
    },
    [
      inspectorOpen,
      current,
      running,
      devToolsState.open,
      devToolsState.dock,
      shouldExcludeRight,
      closeConflictingDevTools,
      dismissExclusivityNotice,
    ],
  );

  const closeInspector = useCallback(() => {
    dismissExclusivityNotice();
    setInspectorMaximized(false);
    setInspectorOpen(false);
  }, [dismissExclusivityNotice]);

  const openInspectorWithExclusivity = useCallback(
    (tab?: string, targetEnvId?: string) => {
      if (tab) setInspectorTab(tab);
      const envId = targetEnvId || current?.id;
      const canCheck = Boolean(envId && (targetEnvId ? true : running));
      if (canCheck && envId && devToolsState.open && shouldExcludeRight(devToolsState.dock)) {
        closeConflictingDevTools(envId);
      } else if (canCheck && envId && inspectorDock === 'right') {
        void hostEnvApi
          .getDevToolsState()
          .then((dt) => {
            if (dt.open && shouldExcludeRight(dt.dock, 'right', dt.size)) closeConflictingDevTools(envId);
          })
          .catch((err) => {
            console.warn('[warren] getDevToolsState failed:', err instanceof Error ? err.message : String(err));
          });
      } else if (!inspectorOpen) {
        dismissExclusivityNotice();
      }
      setInspectorOpen(true);
    },
    [
      current?.id,
      running,
      devToolsState.open,
      devToolsState.dock,
      inspectorDock,
      inspectorOpen,
      shouldExcludeRight,
      closeConflictingDevTools,
      dismissExclusivityNotice,
    ],
  );

  useEffect(() => {
    openInspectorTabRef.current = (pluginId, surfaceId) =>
      openInspectorWithExclusivity(`plugin:${pluginId}:${surfaceId}`);
    onRegisterOpenInspector?.(openInspectorWithExclusivity);
    return () => onRegisterOpenInspector?.(null);
  }, [onRegisterOpenInspector, openInspectorWithExclusivity]);

  const toggleInspector = useCallback(() => {
    if (inspectorOpen) closeInspector();
    else openInspectorWithExclusivity();
  }, [inspectorOpen, closeInspector, openInspectorWithExclusivity]);

  const toggleDevTools = useCallback(() => {
    if (!current || !canNavigate) return;
    if (devToolsState.open) {
      dismissExclusivityNotice();
      void hostEnvApi
        .closeDevTools(current.id, activeSpaceId)
        .then(() => void syncPagePrefs())
        .catch(reportStageIpcError('关闭 DevTools 失败'));
      return;
    }
    // 独立窗口（detach）DevTools 不占用主窗停靠区域，不拆掉双面同屏
    if (splitActive && isDockedDevToolsMode(devToolsState.dock)) onExitSplit?.();
    if (inspectorOpen && shouldExcludeRight(devToolsState.dock)) {
      setInspectorMaximized(false);
      setInspectorOpen(false);
      showExclusivityNotice('inspector');
    } else {
      dismissExclusivityNotice();
    }
    void hostEnvApi
      .openDevTools(current.id, activeSpaceId)
      .then(() => void syncPagePrefs())
      .catch(reportStageIpcError('打开 DevTools 失败'));
  }, [
    current,
    canNavigate,
    activeSpaceId,
    devToolsState.open,
    devToolsState.dock,
    inspectorOpen,
    splitActive,
    onExitSplit,
    shouldExcludeRight,
    syncPagePrefs,
    showExclusivityNotice,
    dismissExclusivityNotice,
  ]);

  const changeDevToolsDock = useCallback(
    (dock: DevToolsDockMode) => {
      if (splitActive && devToolsState.open && isDockedDevToolsMode(dock)) onExitSplit?.();
      if (dock === 'right' && devToolsState.open && inspectorOpen && shouldExcludeRight('right')) {
        setInspectorMaximized(false);
        setInspectorOpen(false);
        showExclusivityNotice('inspector');
      } else {
        dismissExclusivityNotice();
      }
      void hostEnvApi
        .setDevToolsDock(dock)
        .then(() => void syncPagePrefs())
        .catch(reportStageIpcError('切换 DevTools 停靠位置失败'));
    },
    [
      splitActive,
      onExitSplit,
      devToolsState.open,
      inspectorOpen,
      shouldExcludeRight,
      syncPagePrefs,
      showExclusivityNotice,
      dismissExclusivityNotice,
    ],
  );

  const resizeDevTools = useCallback(
    (dock: DockedDevToolsMode, nextSize: number) => {
      if (!current || !running) return;
      setPagePrefs((prev) =>
        prev && prev.envId === current.id && prev.spaceId === activeSpaceId
          ? { ...prev, devTools: { ...prev.devTools, dock, size: nextSize } }
          : prev,
      );
      void hostEnvApi
        .setDevToolsDock(dock, nextSize)
        .then(() => void syncPagePrefs())
        .catch(reportStageIpcError('调整 DevTools 尺寸失败'));
    },
    [current, running, activeSpaceId, setPagePrefs, syncPagePrefs],
  );

  const resetDevToolsSize = useCallback(
    (dock: DockedDevToolsMode) => {
      const viewport = { x: 0, y: 0, width: stageSize.width, height: stageSize.height };
      resizeDevTools(dock, clampDevToolsSize(dock, defaultDevToolsSize(dock), viewport));
    },
    [resizeDevTools, stageSize.width, stageSize.height],
  );

  const resetViewportPreset = useCallback(() => {
    if (!current || !running) return;
    setPagePrefs((prev) =>
      prev && prev.envId === current.id && prev.spaceId === activeSpaceId ? { ...prev, preset: 'auto' } : prev,
    );
    void hostEnvApi
      .setViewportPreset(current.id, activeSpaceId, 'auto')
      .then(() => void syncPagePrefs())
      .catch(reportStageIpcError('还原视口尺寸失败'));
  }, [current, running, activeSpaceId, setPagePrefs, syncPagePrefs]);

  const switchToBottomCoexist = useCallback(() => {
    if (!current || !running) return;
    dismissExclusivityNotice();
    setInspectorDock('bottom');
    setInspectorMaximized(false);
    setInspectorOpen(true);
    if (!devToolsState.open) {
      void hostEnvApi
        .openDevTools(current.id, activeSpaceId)
        .then(() => void syncPagePrefs())
        .catch(reportStageIpcError('打开 DevTools 失败'));
    }
  }, [current, running, devToolsState.open, activeSpaceId, dismissExclusivityNotice, syncPagePrefs]);

  const openFindPopover = useCallback(() => {
    if (!current || !running) return;
    const anchorEl = splitActive
      ? ((rawActiveSpaceId === 'agent' ? agentStageRef?.current : personStageRef?.current) ??
        personStageRef?.current ??
        stageRef.current)
      : stageRef.current;
    if (!anchorEl) return;
    const findSpace: SpaceId = splitActive ? (anchorEl === agentStageRef?.current ? 'agent' : 'person') : activeSpaceId;
    const rect = anchorEl.getBoundingClientRect();
    void hostEnvApi.openPopover({
      id: 'find-in-page',
      anchorRect: {
        x: Math.max(Math.round(rect.left + 8), Math.round(rect.right - 340)),
        y: Math.round(rect.top + 8),
        width: 328,
        height: 1,
      },
      size: { width: 328, height: 42 },
      placement: 'bottom-end',
      focusable: true,
      beyondWindow: true,
      props: { envId: current.id, space: findSpace },
    });
  }, [current, running, splitActive, rawActiveSpaceId, activeSpaceId, agentStageRef, personStageRef, stageRef]);

  useStageShortcuts({
    stageReplaced,
    stageReplacedRef,
    current,
    running,
    canNavigate,
    locked,
    activeSpaceId,
    activeTabId,
    tabCount: tabs.length,
    pluginPopovers,
    toggleDevTools,
    toggleInspector,
    openPluginPopover,
    openFindPopover,
    setAddressFocusToken,
    setPagePrefs,
    onTabCreate,
    onTabClose,
    onTabReopen,
    onTabSelect,
    onNavigate,
    onStart,
  });

  const showTargetUrl = running && current?.id === hoverTarget.envId && Boolean(hoverTarget.url);
  const { devToolsDocked, stageViewport, effectiveDevToolsSize, devToolsSplit, splitPageRect, simLayout } =
    deriveStageMetrics({
      running: Boolean(running),
      tabCount: tabs.length,
      stageSize,
      devToolsState,
      bottomDevToolsHeight: bottomVerticalBudget?.devToolsHeight,
      viewportPreset,
    });
  const controlSummary = current?.controlSummary;
  const showDemoBanner = Boolean(current && effectiveDemoResult && effectiveDemoResult.envId === current.id);
  const showControlBar = shouldShowAgentControlBar({
    hasCurrent: Boolean(current),
    running: Boolean(running),
    splitActive,
    humanTakenOver,
    controlSummary,
    activeSpaceId: rawActiveSpaceId,
    showControlPill: settings.showControlPill ?? true,
  });

  const handleStageTakeover = () => {
    if (!current) return;
    const expectedKey = getAgentExpectedKey(current);
    const options = expectedKey ? { expectedKey } : undefined;
    if (onTakeover) {
      onTakeover(current.id, options);
      return;
    }
    void environmentActions.takeover(current.id, 'agent', options).then((ok) => {
      if (ok && rawActiveSpaceId !== 'agent') {
        if (onSelectSpace) onSelectSpace(current.id, 'agent');
        else void environmentActions.selectSpace(current.id, 'agent');
      }
    });
  };
  const handleStageRelease = () => {
    if (!current) return;
    if (onRelease) onRelease(current.id);
    else {
      void hostEnvApi.release(current.id, 'agent').catch((err) => {
        console.warn('[warren] release agent space failed:', err instanceof Error ? err.message : String(err));
      });
    }
  };
  const handleStageFinishSession = () => {
    if (!current) return;
    if (onFinishSession) onFinishSession(current.id);
    else void environmentActions.finishAgentSession(current.id);
  };
  const handleStageApproveControl = () => {
    if (!current) return;
    if (onApproveControl) onApproveControl(current.id);
    else void environmentActions.approveAgentControl(current.id);
  };
  const handleStageRejectControl = () => {
    if (!current) return;
    if (onRejectControl) onRejectControl(current.id);
    else void environmentActions.rejectAgentControl(current.id);
  };

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
      {current && (
        <EnvironmentAddressBar
          envId={current.id}
          spaceId={activeSpaceId}
          url={currentUrl}
          tabId={activeTabId}
          documentVersion={activeTabDocumentVersion}
          pageKey={activePageKey}
          layoutMode={spaceLayoutMode}
          loading={nav?.loading ?? false}
          editable={Boolean(canNavigate)}
          canStartOnSubmit={Boolean(current && !running)}
          running={Boolean(running)}
          stageReplaced={stageReplaced}
          canGoBack={nav?.canGoBack ?? false}
          canGoForward={nav?.canGoForward ?? false}
          inspectorOpen={inspectorOpen}
          devToolsOpen={devToolsState.open}
          devToolsDock={devToolsState.dock}
          zoomFactor={zoomFactor}
          viewportPreset={viewportPreset}
          hasActiveDownload={hasActiveDownload}
          focusToken={addressFocusToken}
          pluginPopovers={pluginPopovers}
          pluginStatusBadges={pluginStatusBadges}
          pluginInspectorTabs={pluginTabs}
          pluginRailPages={pluginRailPages}
          activePluginPopoverKey={activePopoverKey}
          onToggleInspector={toggleInspector}
          onToggleDevTools={toggleDevTools}
          onChangeDevToolsDock={changeDevToolsDock}
          onResetZoom={() =>
            executeStagePageAction(current.id, activeSpaceId, 'zoomReset', (factor) =>
              setPagePrefs((prev) =>
                prev && prev.envId === current.id && prev.spaceId === activeSpaceId ? { ...prev, zoom: factor } : prev,
              ),
            )
          }
          onOpenFind={openFindPopover}
          onViewportPresetChanged={(preset) =>
            setPagePrefs((prev) =>
              prev && prev.envId === current.id && prev.spaceId === activeSpaceId ? { ...prev, preset } : prev,
            )
          }
          onNavigate={onNavigate}
          onStartAndNavigate={(targetUrl) => onStartAndNavigate(current.id, activeSpaceId, targetUrl)}
          onOpenPluginPopover={(pluginId, surfaceId, anchorRect) =>
            openPluginPopover(pluginId, surfaceId, anchorRect, { toggle: true })
          }
          onOpenPluginPage={(pluginId, surfaceId) => openPluginPage(pluginId, surfaceId)}
          onOpenPluginSurface={(kind, pluginId, surfaceId, anchorRect) => {
            if (kind === 'popover') openPluginPopover(pluginId, surfaceId, anchorRect, { toggle: true });
            else openInspectorWithExclusivity(`plugin:${pluginId}:${surfaceId}`);
          }}
          registerPluginAnchor={registerPluginAnchor}
        />
      )}

      {showDemoBanner && current && (
        <StageDemoBanner
          envId={current.id}
          activeSpaceId={activeSpaceId}
          splitActive={splitActive}
          diagnosticsOpen={demoDiagnosticsOpen}
          onToggleDiagnostics={() => setDemoDiagnosticsOpen((open) => !open)}
          onCloseDiagnostics={() => setDemoDiagnosticsOpen(false)}
          onOpenAgentSpace={() => {
            if (onSelectSpace) onSelectSpace(current.id, 'agent');
            else void environmentActions.selectSpace(current.id, 'agent');
          }}
          onCleanupDemo={() => {
            if (onCleanupDemo) onCleanupDemo(current.id);
            else void environmentActions.cleanupDemo(current.id);
          }}
          onDismissDemo={() => {
            setDemoDiagnosticsOpen(false);
            if (onDismissDemo) onDismissDemo();
            else environmentActions.clearDemoBanner();
          }}
        />
      )}

      {humanTakenOver && current && (
        <StageHumanTakeoverBar controlSummary={controlSummary} onRelease={handleStageRelease} />
      )}

      {showControlBar && controlSummary && current && (
        <StageAgentControlBar
          controlSummary={controlSummary}
          onRelease={handleStageRelease}
          onApproveControl={handleStageApproveControl}
          onRejectControl={handleStageRejectControl}
          onTakeover={handleStageTakeover}
          onFinishSession={handleStageFinishSession}
        />
      )}

      {exclusivityNotice && running && inspectorDock === 'right' && (
        <PanelExclusivityNoticeBar
          collapsed={exclusivityNotice.collapsed}
          compact={exclusivityNotice.compact}
          onSwitchToBottomCoexist={switchToBottomCoexist}
          onDismiss={dismissExclusivityNotice}
        />
      )}

      <StageViewportChrome
        stageContainerRef={stageContainerRef}
        stageRef={stageRef}
        personStageRef={personStageRef}
        agentStageRef={agentStageRef}
        current={current}
        running={Boolean(running)}
        locked={locked}
        splitActive={splitActive}
        tabCount={tabs.length}
        activeSpaceId={activeSpaceId}
        activeTabId={activeTabId}
        activeTabDocumentVersion={activeTabDocumentVersion}
        activePageKey={activePageKey}
        spaceLayoutMode={spaceLayoutMode}
        currentUrl={currentUrl}
        isPinned={isPinned}
        effectiveReady={effectiveReady}
        effectiveEnvCount={effectiveEnvCount}
        effectiveDemoResult={effectiveDemoResult}
        effectiveLoadError={effectiveLoadError}
        devToolsDocked={devToolsDocked}
        devToolsDock={devToolsState.dock}
        effectiveDevToolsSize={effectiveDevToolsSize}
        devToolsGap={devToolsSplit?.gap}
        stageViewport={stageViewport}
        splitPageRect={splitPageRect}
        simLayout={simLayout}
        showTargetUrl={showTargetUrl}
        hoverUrl={hoverTarget.url}
        inspectorOpen={inspectorOpen}
        inspectorDock={inspectorDock}
        inspectorMaximized={inspectorMaximized}
        isBottomDock={isBottomDock}
        activeInspectorTab={activeInspectorTab}
        effectiveInspectorWidth={effectiveInspectorWidth}
        effectiveInspectorHeight={effectiveInspectorHeight}
        rightInspectorBudgetMax={rightInspectorBudgetMax}
        bottomOverflow={bottomVerticalBudget?.overflow}
        events={events}
        snapshot={snapshot}
        snapshotLoading={snapshotLoading}
        activeSnapshotError={activeSnapshotError}
        consoleEntries={consoleEntries}
        networkEntries={networkEntries}
        netRules={netRules}
        netHits={netHits}
        cookies={cookies}
        cookiesLoading={cookiesLoading}
        cookiesError={cookiesError}
        pluginTabs={pluginTabs}
        onRetryLoad={handleRetryLoad}
        onStart={onStart}
        onTabCreate={onTabCreate}
        onTogglePin={onTogglePin}
        onTakeover={onTakeover}
        onRelease={onRelease}
        onFinishSession={onFinishSession}
        onApproveControl={onApproveControl}
        onRejectControl={onRejectControl}
        onResetViewportPreset={resetViewportPreset}
        onResizeDevTools={resizeDevTools}
        onResetDevToolsSize={resetDevToolsSize}
        onInspectorWidthChange={setInspectorWidth}
        onInspectorWidthCommit={persistInspectorWidth}
        onInspectorHeightChange={setInspectorHeight}
        onInspectorHeightCommit={persistInspectorHeight}
        computeMaxBottomInspectorHeight={computeMaxBottomInspectorHeight}
        onNetRuleToggle={onNetRuleToggle}
        onRefreshSnapshot={onRefreshSnapshot}
        onReadCookies={onReadCookies}
        onInspectorDockChange={handleInspectorDockChange}
        onToggleInspectorMaximize={() => setInspectorMaximized((prev) => !prev)}
        onCloseInspector={closeInspector}
      />
    </main>
  );
}
