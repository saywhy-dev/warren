import { hostEnvApi } from '@/lib/host-bridge';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { PanelResizer } from '@/components/ui/panel-resizer';
import { Icon } from '@/components/icons';
import { controlStateLabel, formatAgentRecoverHint, formatInactiveDuration, formatUiError } from '@/lib/labels';
import { cn, isImeEvent } from '@/lib/utils';
import { DevToolsResizeHandle } from './devtools-resize-handle';
import { EnvironmentAddressBar } from './environment-address-bar';
import { EnvironmentInspector } from './environment-inspector';
import { InspectorResizeHandle } from './inspector-resize-handle';
import { SplitStagePane } from './split-stage-pane';
import { executeStagePageAction, reportStageIpcError } from './stage-ipc-actions';
import {
  AgentConnectionDiagnosticsCard,
  getAgentExpectedKey,
  PanelExclusivityNoticeBar,
  SimulatedViewportBackdrop,
  StageEmptyPlaceholder,
  TargetUrlPreviewPill,
} from './stage-overlays';
import type {
  PluginInspectorTab,
  PluginPopoverSurface,
  PluginRailPage,
  PluginStatusBadge,
} from '@/lib/plugin-sdk-types';
import { environmentActions, useEnvironmentState, type OnboardingDemoResult } from '@/state/environment-store';
import { syncSnapshotDocumentVersion, useTelemetryState } from '@/state/telemetry-store';
import {
  openPluginPage,
  openSettings,
  setInspectorDock,
  setInspectorOpen,
  setInspectorTab,
  subscribePluginSurfaceRequests,
  useNavigationState,
  type InspectorDockMode,
} from '@/state/navigation-store';
import {
  computeBottomVerticalBudget,
  computeThreeColumnHorizontalBudget,
  MAIN_STAGE_MIN_WIDTH,
  MIN_BOTTOM_DEVTOOLS_HEIGHT,
  shouldExcludeRightPanels,
} from '@/state/workbench-layout';
import {
  clampDevToolsSize,
  computeDevToolsSplitBounds,
  defaultDevToolsSize,
  DEVTOOLS_RIGHT_SIZE,
  isDockedDevToolsMode,
  type DockedDevToolsMode,
} from '@shared/devtools-layout';
import { computeSimulatedPageBounds } from '@shared/viewport-presets';
import type {
  ConsoleEntry,
  CookieSummary,
  DevToolsDockMode,
  DownloadItemInfo,
  Environment,
  EventRecord,
  NavigationAction,
  NavigationState,
  NetworkEntry,
  NetHit,
  NetRule,
  PageKey,
  ShieldDockAnchor,
  SpaceId,
  SpaceLayoutMode,
  TabRef,
  VersionedSnapshotResult,
  ViewportPresetId,
  ViewportRect,
} from '@shared/types';

interface Props {
  current?: Environment;
  events: EventRecord[];
  snapshot?: VersionedSnapshotResult;
  snapshotLoading: boolean;
  onRefreshSnapshot: (id: string) => void;
  cookies?: CookieSummary[];
  cookiesLoading?: boolean;
  cookiesError?: string;
  onReadCookies: (id: string) => void;
  consoleEntries: ConsoleEntry[];
  networkEntries: NetworkEntry[];
  netRules: NetRule[];
  netHits: NetHit[];
  onNetRuleToggle: (id: string, ruleId: string, enabled: boolean) => void;
  stageRef: RefObject<HTMLDivElement | null>;
  personStageRef?: RefObject<HTMLDivElement | null>;
  agentStageRef?: RefObject<HTMLDivElement | null>;
  spaceLayoutMode?: SpaceLayoutMode;
  stageReplaced?: boolean;
  ready?: boolean;
  environmentCount?: number;
  demoResult?: OnboardingDemoResult;
  loadError?: string;
  onRetryLoad?: () => void;
  maxRightInspectorWidth?: number;
  onRightInspectorWidthChange?: (width: number) => void;
  onInspectorMaximizedChange?: (maximized: boolean) => void;
  onDevToolsDockedChange?: (docked: boolean) => void;
  onExitSplit?: () => void;
  onRegisterOpenInspector?: (handler: ((tab?: string, targetEnvId?: string) => void) | null) => void;
  onStart: (id: string) => void;
  onStartAndNavigate: (id: string, space: SpaceId, url: string) => void;
  onTabSelect: (id: string, space: SpaceId, ref: TabRef) => void;
  onTabClose: (id: string, space: SpaceId, ref: TabRef) => void;
  onTabCreate: (id: string, space: SpaceId) => void;
  onTabReopen: (id: string, space: SpaceId) => void;
  onTakeover?: (id: string, options?: { expectedKey?: Partial<PageKey> }) => void;
  onRelease?: (id: string) => void;
  onFinishSession?: (id: string) => void;
  onApproveControl?: (id: string) => void;
  onRejectControl?: (id: string) => void;
  onSelectSpace?: (id: string, space: SpaceId) => void;
  onCleanupDemo?: (id: string) => void;
  onDismissDemo?: () => void;
  isPinned?: boolean;
  onTogglePin?: (id: string, pinned: boolean, name?: string) => void;
  nav?: NavigationState | null;
  onNavigate: (action: NavigationAction) => void;
  pluginTabs?: PluginInspectorTab[];
  pluginPopovers?: PluginPopoverSurface[];
  pluginStatusBadges?: PluginStatusBadge[];
  pluginRailPages?: PluginRailPage[];
}

const INSPECTOR_WIDTH = { default: 360, min: 280, max: 560 };
const INSPECTOR_WIDTH_KEY = 'warren.inspector.width';
const INSPECTOR_HEIGHT = { default: 300, min: 180 };
const INSPECTOR_HEIGHT_KEY = 'warren.inspector.height';
const EXCLUSIVITY_HINT_COUNT_KEY = 'warren.panelExclusivityHintCount';
const INSPECTOR_TABS = ['events', 'snapshot', 'console', 'network', 'rules', 'storage'] as const;

function computeInspectorMaxHeight(containerHeight: number): number {
  if (!Number.isFinite(containerHeight) || containerHeight <= 0) {
    // 容器尚未完成布局测量时兜底上限，避免把默认 300px 错误夹紧到 240px
    return Math.max(INSPECTOR_HEIGHT.default, 480);
  }
  return Math.max(240, Math.floor(containerHeight * 0.65));
}

function readInitialInspectorWidth(): number {
  try {
    const saved = Number(localStorage.getItem(INSPECTOR_WIDTH_KEY));
    if (Number.isFinite(saved) && saved > 0) {
      return Math.min(INSPECTOR_WIDTH.max, Math.max(INSPECTOR_WIDTH.min, Math.round(saved)));
    }
  } catch (err) {
    console.warn('[warren] read inspector width failed:', err instanceof Error ? err.message : String(err));
  }
  return INSPECTOR_WIDTH.default;
}

function readInitialInspectorHeight(): number {
  try {
    const saved = Number(localStorage.getItem(INSPECTOR_HEIGHT_KEY));
    if (Number.isFinite(saved) && saved > 0) {
      return Math.max(INSPECTOR_HEIGHT.min, Math.round(saved));
    }
  } catch (err) {
    console.warn('[warren] read inspector height failed:', err instanceof Error ? err.message : String(err));
  }
  return INSPECTOR_HEIGHT.default;
}

function nextExclusivityHintCount(): number {
  try {
    const next = (Number(localStorage.getItem(EXCLUSIVITY_HINT_COUNT_KEY)) || 0) + 1;
    localStorage.setItem(EXCLUSIVITY_HINT_COUNT_KEY, String(next));
    return next;
  } catch (err) {
    console.warn('[warren] persist exclusivity hint count failed:', err instanceof Error ? err.message : String(err));
    return 1;
  }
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
  const telemetry = useTelemetryState();
  const effectiveReady = ready ?? true;
  const effectiveEnvCount = environmentCount ?? storeEnvironments.length;
  const effectiveDemoResult = demoResult ?? activeDemoResult;
  const effectiveLoadError = loadError ?? storeLoadError;
  const [demoDiagnosticsOpen, setDemoDiagnosticsOpen] = useState(false);
  const handleRetryLoad = useCallback(() => {
    if (onRetryLoad) {
      onRetryLoad();
      return;
    }
    void environmentActions.retryLoad();
  }, [onRetryLoad]);
  const stageReplacedRef = useRef(stageReplaced);
  useEffect(() => {
    stageReplacedRef.current = stageReplaced;
  }, [stageReplaced]);
  const running = current?.status === 'running';
  const rawActiveSpaceId: SpaceId = current?.activeSpaceId ?? 'person';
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
  const activeTabDocumentVersion = activeTab?.documentVersion;
  const activePageKey =
    current && activeTabId
      ? {
          envId: current.id,
          ...(current.runtime?.runId ? { runId: current.runtime.runId } : {}),
          spaceId: activeSpaceId,
          tabId: activeTabId,
          documentVersion: activeTabDocumentVersion ?? 1,
        }
      : undefined;
  const activeSnapshotError =
    current &&
    telemetry.envId === current.id &&
    telemetry.space === activeSpaceId &&
    telemetry.activeTabId === activeTabId &&
    !telemetry.snapshotLoading
      ? telemetry.snapshotError
      : undefined;
  const locked =
    activeSpaceId === 'agent' &&
    !isHumanTakeover &&
    (activeSpace?.owner === 'agent' || Boolean(activeSpace?.agentSession?.active ?? current?.agentSession?.active));
  const canNavigate = Boolean(running) && !locked;
  const canStartOnSubmit = Boolean(current && !running);
  const activeTabUrl =
    activeSpace?.tabs.find((tab) => tab.id === activeSpace.activeTabId)?.url || activeSpace?.tabs[0]?.url || '';
  const currentUrl = nav?.url || (splitActive ? activeTabUrl : current?.currentUrl || activeTabUrl) || '';
  const [addressFocusToken, setAddressFocusToken] = useState(0);
  const [activePopoverKey, setActivePopoverKey] = useState<string | null>(null);
  const [exclusivityNotice, setExclusivityNotice] = useState<{
    collapsed: 'inspector' | 'devtools';
    compact: boolean;
  } | null>(null);
  const exclusivityTimerRef = useRef<number>(0);

  const dismissExclusivityNotice = useCallback(() => {
    if (exclusivityTimerRef.current) {
      window.clearTimeout(exclusivityTimerRef.current);
      exclusivityTimerRef.current = 0;
    }
    setExclusivityNotice(null);
  }, []);

  const showExclusivityNotice = useCallback((collapsed: 'inspector' | 'devtools') => {
    const count = nextExclusivityHintCount();
    setExclusivityNotice({ collapsed, compact: count > 3 });
    if (exclusivityTimerRef.current) window.clearTimeout(exclusivityTimerRef.current);
    exclusivityTimerRef.current = window.setTimeout(() => {
      setExclusivityNotice(null);
      exclusivityTimerRef.current = 0;
    }, 7000);
  }, []);

  useEffect(() => {
    return () => {
      if (exclusivityTimerRef.current) window.clearTimeout(exclusivityTimerRef.current);
    };
  }, []);

  const pluginAnchorsRef = useRef(new Map<string, HTMLElement>());
  const registerPluginAnchor = useCallback((key: string, el: HTMLElement | null) => {
    if (el) pluginAnchorsRef.current.set(key, el);
    else pluginAnchorsRef.current.delete(key);
  }, []);

  const [pagePrefs, setPagePrefs] = useState<{
    envId: string;
    spaceId: SpaceId;
    zoom: number;
    preset: ViewportPresetId;
    devTools: { open: boolean; dock: DevToolsDockMode; size: number };
    hasActiveDownload: boolean;
  }>();
  const [hoverTarget, setHoverTarget] = useState<{ envId: string; url: string }>({ envId: '', url: '' });

  const activePrefs =
    current && running && pagePrefs?.envId === current.id && pagePrefs.spaceId === activeSpaceId
      ? pagePrefs
      : undefined;
  const zoomFactor = activePrefs?.zoom ?? 1;
  const viewportPreset = activePrefs?.preset ?? 'auto';
  const devToolsState = activePrefs?.devTools ?? {
    open: false,
    dock: 'right' as DevToolsDockMode,
    size: DEVTOOLS_RIGHT_SIZE.default,
  };
  const hasActiveDownload = activePrefs?.hasActiveDownload ?? false;

  const stageContainerRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [stageContainerWidth, setStageContainerWidth] = useState(0);
  const [stageContainerHeight, setStageContainerHeight] = useState(0);
  const { inspectorOpen, inspectorTab, inspectorDock } = useNavigationState();
  const isBottomDock = inspectorDock === 'bottom';
  const [inspectorMaximized, setInspectorMaximized] = useState(false);
  const inspectorTabIds = [...INSPECTOR_TABS, ...pluginTabs.map((tab) => `plugin:${tab.pluginId}:${tab.id}`)];
  const activeInspectorTab = inspectorTabIds.includes(inspectorTab) ? inspectorTab : 'events';
  const [inspectorWidth, setInspectorWidth] = useState(readInitialInspectorWidth);
  const [inspectorHeight, setInspectorHeight] = useState(readInitialInspectorHeight);

  const containerRightBudget =
    stageContainerWidth > 0
      ? computeThreeColumnHorizontalBudget({
          // 扣除舞台槽位左右 px-1.5（共 12px）内边距，确保实际 stage-placeholder 与 viewport 宽度严格 ≥ 420px
          windowWidth: Math.max(0, stageContainerWidth - 12),
          sidebarWidth: 0,
          rightPanelWidth: inspectorWidth,
          minRightPanelWidth: INSPECTOR_WIDTH.min,
          minStageWidth: MAIN_STAGE_MIN_WIDTH,
        })
      : null;
  const propRightMax =
    maxRightInspectorWidth !== undefined && Number.isFinite(maxRightInspectorWidth)
      ? Math.max(0, Math.floor(maxRightInspectorWidth))
      : undefined;
  const containerRightMax =
    stageContainerWidth > 0 ? Math.max(0, stageContainerWidth - MAIN_STAGE_MIN_WIDTH) : undefined;
  const rightInspectorBudgetMax =
    propRightMax !== undefined && containerRightMax !== undefined
      ? Math.min(INSPECTOR_WIDTH.max, propRightMax, containerRightMax)
      : propRightMax !== undefined
        ? Math.min(INSPECTOR_WIDTH.max, propRightMax)
        : containerRightMax !== undefined
          ? Math.min(INSPECTOR_WIDTH.max, containerRightMax)
          : INSPECTOR_WIDTH.max;
  const requestedRightWidth = containerRightBudget
    ? Math.min(inspectorWidth, containerRightBudget.rightPanelWidth)
    : inspectorWidth;
  const effectiveInspectorWidth =
    rightInspectorBudgetMax < INSPECTOR_WIDTH.min
      ? rightInspectorBudgetMax
      : Math.min(rightInspectorBudgetMax, Math.max(INSPECTOR_WIDTH.min, requestedRightWidth));

  const inspectorWidthRef = useRef(effectiveInspectorWidth);
  useEffect(() => {
    inspectorWidthRef.current = effectiveInspectorWidth;
  }, [effectiveInspectorWidth]);

  useEffect(() => {
    onRightInspectorWidthChange?.(inspectorOpen && !isBottomDock && !inspectorMaximized ? inspectorWidth : 0);
  }, [inspectorOpen, isBottomDock, inspectorMaximized, inspectorWidth, onRightInspectorWidthChange]);

  const persistInspectorWidth = useCallback((nextWidth: number) => {
    try {
      localStorage.setItem(INSPECTOR_WIDTH_KEY, String(Math.round(nextWidth)));
    } catch (err) {
      console.warn('[warren] persist inspector width failed:', err instanceof Error ? err.message : String(err));
    }
  }, []);

  const persistInspectorHeight = useCallback((nextHeight: number) => {
    try {
      localStorage.setItem(INSPECTOR_HEIGHT_KEY, String(Math.round(nextHeight)));
    } catch (err) {
      console.warn('[warren] persist inspector height failed:', err instanceof Error ? err.message : String(err));
    }
  }, []);

  const hasBottomDevTools = Boolean(running && devToolsState.open && devToolsState.dock === 'bottom');
  const bottomVerticalBudget =
    stageContainerHeight > 0
      ? computeBottomVerticalBudget({
          stageContainerHeight,
          inspectorOpen: inspectorOpen && !inspectorMaximized,
          inspectorDock,
          inspectorHeight: Math.min(
            Math.max(INSPECTOR_HEIGHT.min, inspectorHeight),
            computeInspectorMaxHeight(stageContainerHeight),
          ),
          devToolsOpen: hasBottomDevTools,
          devToolsDock: devToolsState.dock,
          devToolsHeight: hasBottomDevTools ? devToolsState.size : 0,
        })
      : null;

  const computeMaxBottomInspectorHeight = useCallback(
    (containerHeight: number) => {
      const ratioMax = computeInspectorMaxHeight(containerHeight);
      if (!Number.isFinite(containerHeight) || containerHeight <= 0) return ratioMax;
      const budget = computeBottomVerticalBudget({
        stageContainerHeight: containerHeight,
        inspectorOpen: true,
        inspectorDock: 'bottom',
        inspectorHeight: ratioMax,
        devToolsOpen: hasBottomDevTools,
        devToolsDock: devToolsState.dock,
        devToolsHeight: hasBottomDevTools ? MIN_BOTTOM_DEVTOOLS_HEIGHT : 0,
      });
      return Math.min(ratioMax, budget.inspectorHeight);
    },
    [hasBottomDevTools, devToolsState.dock],
  );

  const effectiveInspectorHeight =
    bottomVerticalBudget && isBottomDock && inspectorOpen && !inspectorMaximized
      ? bottomVerticalBudget.inspectorHeight
      : stageContainerHeight > 0
        ? Math.min(Math.max(INSPECTOR_HEIGHT.min, inspectorHeight), computeInspectorMaxHeight(stageContainerHeight))
        : Math.max(INSPECTOR_HEIGHT.min, inspectorHeight);

  const shieldDockAnchor: ShieldDockAnchor =
    inspectorOpen && isBottomDock && !inspectorMaximized ? 'top-right-compact' : 'bottom-center';

  useEffect(() => {
    void hostEnvApi.setShieldDockAnchor(shieldDockAnchor).catch((err) => {
      console.warn('[warren] sync shield dock anchor failed:', err instanceof Error ? err.message : String(err));
    });
  }, [shieldDockAnchor]);

  useEffect(() => {
    onInspectorMaximizedChange?.(inspectorOpen && inspectorMaximized);
  }, [inspectorOpen, inspectorMaximized, onInspectorMaximizedChange]);

  const devToolsDockedAny = Boolean(running && devToolsState.open && isDockedDevToolsMode(devToolsState.dock));
  useEffect(() => {
    onDevToolsDockedChange?.(devToolsDockedAny);
  }, [devToolsDockedAny, onDevToolsDockedChange]);

  useEffect(() => {
    return () => {
      onInspectorMaximizedChange?.(false);
      onDevToolsDockedChange?.(false);
    };
  }, [onInspectorMaximizedChange, onDevToolsDockedChange]);

  useEffect(() => {
    return hostEnvApi.onTargetUrl((payload) => setHoverTarget(payload));
  }, []);

  const syncPagePrefs = useCallback(async () => {
    if (!current || !running) return;
    const envId = current.id;
    const spaceId = activeSpaceId;
    const [z, p, d, dl] = await Promise.all([
      hostEnvApi.getZoom(envId, spaceId),
      hostEnvApi.getViewportPreset(envId, spaceId),
      hostEnvApi.getDevToolsState(),
      hostEnvApi.downloads(envId),
    ]).catch((err) => {
      console.warn('[stage] syncPagePrefs failed:', formatUiError(err));
      return [] as const;
    });
    if (!z || !p || !d || !dl) return;
    setPagePrefs({
      envId,
      spaceId,
      zoom: z.factor,
      preset: p.preset,
      devTools: d,
      hasActiveDownload: dl.some((item) => item.state === 'progressing'),
    });
  }, [current, running, activeSpaceId]);

  const currentId = current?.id;
  useEffect(() => {
    if (!currentId || !running || activeTabDocumentVersion === undefined) return;
    syncSnapshotDocumentVersion(currentId, activeSpaceId, activeTabId, activeTabDocumentVersion);
  }, [currentId, running, activeSpaceId, activeTabId, activeTabDocumentVersion]);

  useEffect(() => {
    if (!currentId || !running || stageReplaced) return;
    let cancelled = false;
    const downloadStates = new Map<string, DownloadItemInfo['state']>();
    let downloadDeltaVersion = 0;

    const applyDownloadList = (dl: DownloadItemInfo[], startVersion: number) => {
      if (downloadDeltaVersion === startVersion) {
        downloadStates.clear();
        for (const item of dl) downloadStates.set(item.downloadId, item.state);
      } else {
        for (const item of dl) {
          if (!downloadStates.has(item.downloadId)) {
            downloadStates.set(item.downloadId, item.state);
          }
        }
      }
      return [...downloadStates.values()].some((s) => s === 'progressing');
    };

    const pullPrefs = (withDownloads: boolean) => {
      const startVersion = downloadDeltaVersion;
      void Promise.all([
        hostEnvApi.getZoom(currentId, activeSpaceId),
        hostEnvApi.getViewportPreset(currentId, activeSpaceId),
        hostEnvApi.getDevToolsState(),
        withDownloads ? hostEnvApi.downloads(currentId) : Promise.resolve(null),
      ])
        .then(([z, p, d, dl]) => {
          if (cancelled) return;
          const nextActive = dl ? applyDownloadList(dl, startVersion) : undefined;
          setPagePrefs((prev) => ({
            envId: currentId,
            spaceId: activeSpaceId,
            zoom: z.factor,
            preset: p.preset,
            devTools: d,
            hasActiveDownload:
              nextActive ??
              (prev && prev.envId === currentId && prev.spaceId === activeSpaceId ? prev.hasActiveDownload : false),
          }));
        })
        .catch((err) => {
          if (!cancelled) console.warn('[stage] pullPrefs failed:', formatUiError(err));
        });
    };
    pullPrefs(true);
    const unsubDownload =
      typeof hostEnvApi.onDownloadDelta === 'function'
        ? hostEnvApi.onDownloadDelta((payload) => {
            const download = payload?.download;
            if (!download?.downloadId || download.envId !== currentId) return;
            downloadDeltaVersion += 1;
            downloadStates.set(download.downloadId, download.state);
            const hasActive = [...downloadStates.values()].some((s) => s === 'progressing');
            setPagePrefs((prev) =>
              prev && prev.envId === currentId && prev.spaceId === activeSpaceId
                ? { ...prev, hasActiveDownload: hasActive }
                : prev,
            );
          })
        : undefined;
    const unsub = hostEnvApi.onAppInvalidated((event) => {
      if (event.scope === 'pagePrefs' && (!event.envId || event.envId === currentId)) pullPrefs(false);
    });
    return () => {
      cancelled = true;
      unsubDownload?.();
      unsub();
    };
  }, [currentId, running, activeSpaceId, activeTabId, nav?.url, stageReplaced]);

  const shouldExcludeRight = useCallback(
    (
      dock: DevToolsDockMode = devToolsState.dock,
      targetInspectorDock: InspectorDockMode = inspectorDock,
      size: number = devToolsState.size,
    ) =>
      shouldExcludeRightPanels({
        stageContainerWidth: stageContainerRef.current?.getBoundingClientRect().width ?? 0,
        inspectorWidth: inspectorWidthRef.current,
        inspectorDock: targetInspectorDock,
        devToolsDock: dock,
        devToolsSize: size,
      }),
    [devToolsState.dock, devToolsState.size, inspectorDock],
  );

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
  }, [dismissExclusivityNotice, setInspectorMaximized]);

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
    onRegisterOpenInspector?.(openInspectorWithExclusivity);
    return () => onRegisterOpenInspector?.(null);
  }, [onRegisterOpenInspector, openInspectorWithExclusivity]);

  const toggleInspector = useCallback(() => {
    if (inspectorOpen) {
      closeInspector();
      return;
    }
    openInspectorWithExclusivity();
  }, [inspectorOpen, closeInspector, openInspectorWithExclusivity]);

  const toggleDevTools = useCallback(() => {
    if (!current || !canNavigate) return;
    if (devToolsState.open) {
      dismissExclusivityNotice();
      void hostEnvApi
        .closeDevTools(current.id, activeSpaceId)
        .then(() => void syncPagePrefs())
        .catch(reportStageIpcError('关闭 DevTools 失败'));
    } else {
      // 独立窗口（detach）DevTools 不占用主窗停靠区域，不拆掉双面同屏
      if (splitActive && isDockedDevToolsMode(devToolsState.dock)) {
        onExitSplit?.();
      }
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
    }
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
    setInspectorMaximized,
  ]);

  const changeDevToolsDock = useCallback(
    (dock: DevToolsDockMode) => {
      if (splitActive && devToolsState.open && isDockedDevToolsMode(dock)) {
        onExitSplit?.();
      }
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
      setInspectorMaximized,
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
    [current, running, activeSpaceId, syncPagePrefs],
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
  }, [current, running, activeSpaceId, syncPagePrefs]);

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
  }, [
    current,
    running,
    devToolsState.open,
    activeSpaceId,
    dismissExclusivityNotice,
    syncPagePrefs,
    setInspectorMaximized,
  ]);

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
      const width = options?.width ?? surface?.width ?? 360;
      const height = options?.height ?? surface?.height ?? 420;
      setActivePopoverKey(key);
      void hostEnvApi.openPopover({
        id: 'plugin-popover',
        anchorRect: resolvedAnchor,
        size: { width, height },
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
          ...(current && activeTabId
            ? {
                pageKey: {
                  envId: current.id,
                  ...(current.runtime?.runId ? { runId: current.runtime.runId } : {}),
                  spaceId: activeSpaceId,
                  tabId: activeTabId,
                  documentVersion: activeTabDocumentVersion ?? 1,
                },
              }
            : {}),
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
      spaceLayoutMode,
    ],
  );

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

  useEffect(() => {
    return hostEnvApi.onPluginShortcut((payload) => {
      if (stageReplaced || stageReplacedRef.current) return;
      if (payload.kind !== 'popover') return;
      const target = pluginPopovers.find((pop) => pop.pluginId === payload.pluginId && pop.id === payload.surfaceId);
      if (target) openPluginPopover(target.pluginId, target.id, undefined, { toggle: true });
    });
  }, [pluginPopovers, openPluginPopover, stageReplaced]);

  useEffect(() => {
    return hostEnvApi.onBrowserShortcut((shortcut) => {
      if (shortcut === 'commandBar' || shortcut === 'toggleSplit' || shortcut === 'fleetWall') return;
      if (stageReplaced || stageReplacedRef.current) return;
      if (shortcut === 'devtools') {
        if (canNavigate && current) toggleDevTools();
        return;
      }
      if (shortcut === 'inspector') {
        toggleInspector();
        return;
      }
      if (!current || !running) return;
      if (shortcut === 'newTab') {
        if (!locked) onTabCreate(current.id, activeSpaceId);
        return;
      }
      if (shortcut === 'closeTab') {
        if (!locked && activeTabId) onTabClose(current.id, activeSpaceId, activeTabId);
        return;
      }
      if (shortcut === 'reopenTab') {
        if (!locked) onTabReopen(current.id, activeSpaceId);
        return;
      }
      if (shortcut === 'reload') {
        if (canNavigate) onNavigate({ kind: 'reload' });
        return;
      }
      if (shortcut === 'hardReload') {
        if (canNavigate) onNavigate({ kind: 'hardReload' });
        return;
      }
      if (shortcut === 'focusAddress') {
        setAddressFocusToken((token) => token + 1);
        return;
      }
      if (shortcut === 'find' || shortcut === 'findNext' || shortcut === 'findPrev') {
        openFindPopover();
        return;
      }
      if (shortcut === 'zoomIn' || shortcut === 'zoomOut' || shortcut === 'zoomReset') {
        executeStagePageAction(current.id, activeSpaceId, shortcut, (factor) =>
          setPagePrefs((prev) =>
            prev && prev.envId === current.id && prev.spaceId === activeSpaceId ? { ...prev, zoom: factor } : prev,
          ),
        );
        return;
      }
      if (shortcut === 'print' || shortcut === 'savePage') {
        executeStagePageAction(current.id, activeSpaceId, shortcut);
        return;
      }
      if (typeof shortcut === 'object' && 'selectTab' in shortcut) {
        if (!locked && shortcut.selectTab <= tabs.length) onTabSelect(current.id, activeSpaceId, shortcut.selectTab);
      }
    });
  }, [
    stageReplaced,
    canNavigate,
    current,
    running,
    activeSpaceId,
    activeTabId,
    locked,
    tabs.length,
    toggleDevTools,
    toggleInspector,
    pluginPopovers,
    openPluginPopover,
    openFindPopover,
    onTabCreate,
    onTabClose,
    onNavigate,
    onTabSelect,
    onTabReopen,
  ]);

  useEffect(() => {
    if (splitActive) return;
    const node = stageRef.current;
    if (!node) return;
    const sync = () => {
      const rect = node.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      setStageSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    const frame = window.requestAnimationFrame(sync);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [stageRef, splitActive]);

  useEffect(() => {
    const node = stageContainerRef.current;
    if (!node) return;
    const sync = () => {
      const rect = node.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      setStageContainerWidth((prev) => (prev === width ? prev : width));
      setStageContainerHeight((prev) => (prev === height ? prev : height));
    };
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    const frame = window.requestAnimationFrame(sync);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);

  // 未启动环境时按 Enter 快速拉起（不在输入框/按钮/弹窗或 IME 组合态中时触发）
  useEffect(() => {
    if (!current || running || stageReplaced) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeEvent(event)) return;
      if (event.key !== 'Enter' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('input, textarea, select, button, a, [contenteditable="true"], [role="dialog"]')
      )
        return;
      event.preventDefault();
      onStart(current.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [current, running, stageReplaced, onStart]);

  const openInspectorPluginTab = useCallback(
    (pluginId: string, surfaceId: string) => {
      openInspectorWithExclusivity(`plugin:${pluginId}:${surfaceId}`);
    },
    [openInspectorWithExclusivity],
  );

  const openPluginSurface = useCallback(
    (kind: 'popover' | 'inspectorTab', pluginId: string, surfaceId: string, anchorRect?: ViewportRect) => {
      if (kind === 'popover') {
        openPluginPopover(pluginId, surfaceId, anchorRect, { toggle: true });
        return;
      }
      openInspectorPluginTab(pluginId, surfaceId);
    },
    [openPluginPopover, openInspectorPluginTab],
  );

  useEffect(() => {
    const unsubDismissed = hostEnvApi.onPopoverDismissed((payload) => {
      if (payload.id === 'plugin-popover') setActivePopoverKey(null);
    });
    const unsubAction = hostEnvApi.onPopoverAction((event) => {
      if (event.id !== 'plugin-popover') return;
      if (event.action === 'toast') {
        const { kind, title, description } = event.payload;
        if (kind === 'error') toast.error(title, description ? { description } : undefined);
        else if (kind === 'info') toast.info(title, description ? { description } : undefined);
        else toast.success(title, description ? { description } : undefined);
      } else if (event.action === 'openPluginPage') {
        openPluginPage(event.payload.pluginId, event.payload.surfaceId);
      } else if (event.action === 'openInspectorTab') {
        openInspectorPluginTab(event.payload.pluginId, event.payload.surfaceId);
      } else if (event.action === 'openSettings') {
        openSettings(event.payload.section);
      }
    });
    return () => {
      unsubDismissed();
      unsubAction();
    };
  }, [openInspectorPluginTab]);

  useEffect(() => {
    return subscribePluginSurfaceRequests({
      onPopover: (req) =>
        openPluginPopover(req.pluginId, req.surfaceId, undefined, {
          width: req.width,
          height: req.height,
        }),
      onInspector: (req) => openInspectorPluginTab(req.pluginId, req.surfaceId),
    });
  }, [openPluginPopover, openInspectorPluginTab]);

  // 切入全屏设置页/插件页时自动收起悬空浮窗；环境/空间/URL/页面代际/布局变化时同步更新已打开的浮窗上下文
  const activeRunId = current?.runtime?.runId;
  useEffect(() => {
    if (stageReplaced) {
      void hostEnvApi.closePopover('plugin-popover');
      return;
    }
    if (!activePopoverKey) return;
    const syncedPageKey =
      current?.id && activeTabId
        ? {
            envId: current.id,
            ...(activeRunId ? { runId: activeRunId } : {}),
            spaceId: activeSpaceId,
            tabId: activeTabId,
            documentVersion: activeTabDocumentVersion ?? 1,
          }
        : undefined;
    void hostEnvApi.updatePopover('plugin-popover', {
      props: {
        environmentId: current?.id,
        space: activeSpaceId,
        url: currentUrl,
        ...(activeTabId ? { tabId: activeTabId } : {}),
        ...(activeTabDocumentVersion !== undefined ? { documentVersion: activeTabDocumentVersion } : {}),
        ...(syncedPageKey ? { pageKey: syncedPageKey } : {}),
        layoutMode: spaceLayoutMode,
      },
    });
  }, [
    stageReplaced,
    activePopoverKey,
    current?.id,
    activeRunId,
    activeSpaceId,
    currentUrl,
    activeTabId,
    activeTabDocumentVersion,
    spaceLayoutMode,
  ]);

  const showTargetUrl = running && current?.id === hoverTarget.envId && Boolean(hoverTarget.url);
  const devToolsDocked =
    Boolean(running) && tabs.length > 0 && devToolsState.open && isDockedDevToolsMode(devToolsState.dock);
  const stageViewport = { x: 0, y: 0, width: stageSize.width, height: stageSize.height };
  const effectiveDevToolsSize =
    devToolsState.dock === 'bottom' && bottomVerticalBudget ? bottomVerticalBudget.devToolsHeight : devToolsState.size;
  const devToolsSplit =
    devToolsDocked && stageSize.width > 0 && stageSize.height > 0
      ? computeDevToolsSplitBounds({
          viewport: stageViewport,
          mode: devToolsState.dock,
          size: effectiveDevToolsSize,
          docked: true,
        })
      : undefined;
  const splitPageRect = devToolsSplit?.page ?? stageViewport;
  const simLayout =
    running && tabs.length > 0 && stageSize.width > 0 && stageSize.height > 0 && viewportPreset !== 'auto'
      ? computeSimulatedPageBounds(splitPageRect, viewportPreset)
      : undefined;

  const controlSummary = current?.controlSummary;
  const showDemoBanner = Boolean(current && effectiveDemoResult && effectiveDemoResult.envId === current.id);
  const showControlBar = Boolean(
    current && running && !splitActive && !humanTakenOver && controlSummary && controlSummary.state !== 'idle',
  );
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
  const handleStageFinishSession = () => {
    if (!current) return;
    if (onFinishSession) {
      onFinishSession(current.id);
      return;
    }
    void environmentActions.finishAgentSession(current.id);
  };
  const handleStageRelease = () => {
    if (!current) return;
    if (onRelease) {
      onRelease(current.id);
      return;
    }
    void hostEnvApi.release(current.id, 'agent').catch((err) => {
      console.warn('[warren] release agent space failed:', err instanceof Error ? err.message : String(err));
    });
  };
  const handleStageApproveControl = () => {
    if (!current) return;
    if (onApproveControl) {
      onApproveControl(current.id);
      return;
    }
    void environmentActions.approveAgentControl(current.id);
  };
  const handleStageRejectControl = () => {
    if (!current) return;
    if (onRejectControl) {
      onRejectControl(current.id);
      return;
    }
    void environmentActions.rejectAgentControl(current.id);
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
          canStartOnSubmit={canStartOnSubmit}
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
          onStartAndNavigate={(targetUrl) => {
            onStartAndNavigate(current.id, activeSpaceId, targetUrl);
          }}
          onOpenPluginPopover={(pluginId, surfaceId, anchorRect) =>
            openPluginPopover(pluginId, surfaceId, anchorRect, { toggle: true })
          }
          onOpenPluginPage={(pluginId, surfaceId) => openPluginPage(pluginId, surfaceId)}
          onOpenPluginSurface={openPluginSurface}
          registerPluginAnchor={registerPluginAnchor}
        />
      )}

      {showDemoBanner && current && (
        <div
          data-slot="onboarding-demo-banner"
          className="flex shrink-0 flex-col gap-2 border-b border-accent-strong/25 bg-accent-soft/60 px-3 py-2 text-xs text-foreground"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Badge variant="info" className="shrink-0">
                本地内置演示
              </Badge>
              <span className="min-w-0 text-[12px] leading-snug text-foreground">
                “我的空间”与“Agent 空间”已在本地沙盘完成一次示例标记，可点击切到 Agent 查看、体验接管或结束托管
              </span>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {activeSpaceId !== 'agent' && !splitActive && (
                <Button
                  size="xs"
                  variant="secondary"
                  data-slot="demo-open-agent-space"
                  onClick={() => {
                    if (onSelectSpace) onSelectSpace(current.id, 'agent');
                    else void environmentActions.selectSpace(current.id, 'agent');
                  }}
                >
                  <Icon name="Robot" className="size-3" />
                  切到 Agent 查看
                </Button>
              )}
              <Button
                size="xs"
                variant="outline"
                data-slot="demo-connect-agent"
                onClick={() => setDemoDiagnosticsOpen((open) => !open)}
              >
                <Icon name="Code" className="size-3" />
                连接已有 Agent
              </Button>
              <Button
                size="xs"
                variant="outline"
                data-slot="demo-cleanup-button"
                onClick={() => {
                  if (onCleanupDemo) onCleanupDemo(current.id);
                  else void environmentActions.cleanupDemo(current.id);
                }}
              >
                <Icon name="Trash" className="size-3" />
                清理示例环境
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="收起示例引导"
                onClick={() => {
                  setDemoDiagnosticsOpen(false);
                  if (onDismissDemo) onDismissDemo();
                  else environmentActions.clearDemoBanner();
                }}
              >
                <Icon name="X" />
              </Button>
            </div>
          </div>
          {demoDiagnosticsOpen && (
            <AgentConnectionDiagnosticsCard
              envId={current.id}
              demoCompleted
              onClose={() => setDemoDiagnosticsOpen(false)}
              className="max-w-full"
            />
          )}
        </div>
      )}

      {humanTakenOver && current && (
        <div
          data-slot="human-takeover-bar"
          className="flex min-h-7 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-success/30 bg-success-soft/60 px-3 py-1 text-xs text-foreground"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            <span className="size-1.5 shrink-0 rounded-full bg-[var(--success)]" aria-hidden />
            <span className="truncate font-medium">你正在接管 Agent 空间</span>
            <span className="hidden truncate text-muted-foreground sm:inline">
              · {controlSummary ? formatAgentRecoverHint(controlSummary.canAgentRecover) : '可直接操作当前页面'}
            </span>
          </span>
          <Button
            size="xs"
            variant="outline"
            data-slot="human-takeover-release"
            className="h-5 shrink-0 rounded-full border-success/40 bg-background/80 px-2.5 text-[11px] whitespace-nowrap hover:bg-background"
            onClick={handleStageRelease}
          >
            <Icon name="Release" className="size-3" />
            交还给 Agent
          </Button>
        </div>
      )}

      {showControlBar && controlSummary && current && (
        <div
          data-slot="agent-control-bar"
          data-control-state={controlSummary.state}
          className={cn(
            'flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1 text-xs',
            controlSummary.state === 'inactive-warning' || controlSummary.state === 'awaiting-approval'
              ? 'border-warning/35 bg-warning-soft/70 text-warning-text'
              : controlSummary.state === 'human-takeover'
                ? 'border-success/30 bg-success-soft/60 text-success-text'
                : 'border-accent-strong/25 bg-accent-soft/55 text-foreground',
          )}
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <Icon
              name={
                controlSummary.state === 'inactive-warning' || controlSummary.state === 'awaiting-approval'
                  ? 'AlertTriangle'
                  : controlSummary.state === 'human-takeover'
                    ? 'User'
                    : 'Robot'
              }
              className="size-3.5 shrink-0"
            />
            <span className="shrink-0 font-semibold">{controlStateLabel(controlSummary.state)}</span>
            {controlSummary.state === 'acting' && (
              <span className="truncate text-foreground/85">
                ·{' '}
                {[controlSummary.callerLabel, controlSummary.currentOrLastAction].filter(Boolean).join('：') ||
                  '正在执行步骤'}
              </span>
            )}
            {controlSummary.state === 'awaiting-approval' && (
              <span className="truncate">
                ·{' '}
                {[controlSummary.callerLabel, controlSummary.currentOrLastAction].filter(Boolean).join(' · ') ||
                  '等待你确认首次控制权'}
              </span>
            )}
            {controlSummary.state === 'locked-standby' && (
              <span className="truncate text-muted-foreground">
                ·{' '}
                {controlSummary.callerLabel
                  ? `${controlSummary.callerLabel} 持锁待命，当前无在途动作`
                  : '已持有写锁，当前无在途动作'}
              </span>
            )}
            {controlSummary.state === 'waiting-next-step' && (
              <span className="truncate text-muted-foreground">
                ·{' '}
                {controlSummary.currentOrLastAction
                  ? `上次操作：${controlSummary.currentOrLastAction}`
                  : '已释放瞬时写锁，保留托管会话'}
                {controlSummary.inactiveMs !== undefined
                  ? `（${formatInactiveDuration(controlSummary.inactiveMs)}）`
                  : ''}
              </span>
            )}
            {controlSummary.state === 'inactive-warning' && (
              <span className="truncate">
                · 长时间无新动作（{formatInactiveDuration(controlSummary.inactiveMs)}）
                {controlSummary.currentOrLastAction ? ` · 上次操作：${controlSummary.currentOrLastAction}` : ''}
                {' · 调用方可能仍在长耗时推理，也可能已异常退出'}
              </span>
            )}
            {controlSummary.state === 'human-takeover' && (
              <span className="truncate text-foreground/85">
                · {formatAgentRecoverHint(controlSummary.canAgentRecover)}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {controlSummary.state === 'human-takeover' ? (
              <Button
                size="xs"
                variant="outline"
                data-slot="agent-control-release"
                className="h-5 rounded-full px-2.5 text-[11px] whitespace-nowrap"
                onClick={handleStageRelease}
              >
                <Icon name="Release" className="size-3" />
                交还给 Agent
              </Button>
            ) : controlSummary.state === 'awaiting-approval' ? (
              <>
                <Button
                  size="xs"
                  variant="default"
                  data-slot="agent-control-approve-control"
                  className="h-5 rounded-full px-2.5 text-[11px] whitespace-nowrap"
                  onClick={handleStageApproveControl}
                >
                  <Icon name="Check" className="size-3" />
                  批准接管
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  data-slot="agent-control-reject-control"
                  className="h-5 rounded-full px-2.5 text-[11px] whitespace-nowrap"
                  onClick={handleStageRejectControl}
                >
                  <Icon name="X" className="size-3" />
                  拒绝
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="xs"
                  variant="secondary"
                  data-slot="agent-control-takeover"
                  className="h-5 rounded-full px-2.5 text-[11px] whitespace-nowrap"
                  onClick={handleStageTakeover}
                >
                  <Icon name="Grab" className="size-3" />
                  由我接管页面
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  data-slot="agent-control-finish"
                  className="h-5 rounded-full px-2.5 text-[11px] whitespace-nowrap"
                  onClick={handleStageFinishSession}
                >
                  仅结束本次托管
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      {exclusivityNotice && running && inspectorDock === 'right' && (
        <PanelExclusivityNoticeBar
          collapsed={exclusivityNotice.collapsed}
          compact={exclusivityNotice.compact}
          onSwitchToBottomCoexist={switchToBottomCoexist}
          onDismiss={dismissExclusivityNotice}
        />
      )}

      <div
        ref={stageContainerRef}
        data-slot="stage-container"
        data-inspector-dock={inspectorDock}
        data-bottom-budget-overflow={bottomVerticalBudget ? String(bottomVerticalBudget.overflow) : undefined}
        className={cn(
          'relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-canvas',
          isBottomDock ? 'flex-col' : 'flex-row',
        )}
      >
        <div
          className={cn(
            'min-w-0 flex-1 px-1.5 pt-0 pb-1.5',
            isBottomDock ? 'min-h-[160px]' : 'h-full min-h-0',
            inspectorOpen && inspectorMaximized && 'hidden',
          )}
        >
          {splitActive && current ? (
            <SplitStagePane
              current={current}
              personStageRef={personStageRef}
              agentStageRef={agentStageRef}
              onStart={onStart}
              onTabCreate={onTabCreate}
              onTakeover={onTakeover}
              onRelease={onRelease}
              onFinishSession={onFinishSession}
              onApproveControl={onApproveControl}
              onRejectControl={onRejectControl}
            />
          ) : (
            <div
              ref={stageRef}
              data-slot="stage-placeholder"
              className={cn(
                'relative h-full overflow-hidden rounded-[var(--shell-stage-radius)] border border-border-strong',
                devToolsDocked ? 'bg-sheet-inset' : 'bg-canvas',
              )}
            >
              {(!running || tabs.length === 0) && (
                <StageEmptyPlaceholder
                  current={current}
                  running={Boolean(running)}
                  locked={locked}
                  activeSpaceId={activeSpaceId}
                  isPinned={isPinned}
                  ready={effectiveReady}
                  environmentCount={effectiveEnvCount}
                  demoResult={effectiveDemoResult}
                  loadError={effectiveLoadError}
                  onRetryLoad={handleRetryLoad}
                  onStart={onStart}
                  onTabCreate={onTabCreate}
                  onTogglePin={onTogglePin}
                />
              )}
              {simLayout?.emulated && (
                <SimulatedViewportBackdrop
                  container={splitPageRect}
                  layout={simLayout}
                  roundedOuter={!devToolsDocked}
                  onReset={resetViewportPreset}
                />
              )}
              {devToolsDocked && devToolsSplit?.gap && isDockedDevToolsMode(devToolsState.dock) && (
                <DevToolsResizeHandle
                  dock={devToolsState.dock}
                  size={effectiveDevToolsSize}
                  viewport={stageViewport}
                  gap={devToolsSplit.gap}
                  onResize={resizeDevTools}
                  onReset={resetDevToolsSize}
                />
              )}
              {showTargetUrl && <TargetUrlPreviewPill url={hoverTarget.url} />}
            </div>
          )}
        </div>

        {inspectorOpen && !inspectorMaximized && !isBottomDock && (
          <PanelResizer
            label="调整右侧工作台宽度"
            controls="warren-inspector-pane"
            direction="right"
            value={effectiveInspectorWidth}
            defaultValue={INSPECTOR_WIDTH.default}
            min={INSPECTOR_WIDTH.min}
            max={Math.max(INSPECTOR_WIDTH.min, rightInspectorBudgetMax)}
            onResize={setInspectorWidth}
            onResizeEnd={persistInspectorWidth}
            onReset={() => {
              setInspectorWidth(INSPECTOR_WIDTH.default);
              persistInspectorWidth(INSPECTOR_WIDTH.default);
            }}
          />
        )}

        {inspectorOpen && (
          <div
            id="warren-inspector-pane"
            data-slot="inspector-pane"
            data-dock={inspectorDock}
            style={
              inspectorMaximized
                ? undefined
                : isBottomDock
                  ? { height: `${effectiveInspectorHeight}px` }
                  : { width: `${effectiveInspectorWidth}px` }
            }
            className={cn(
              'flex min-h-0 min-w-0 flex-col overflow-hidden bg-canvas',
              inspectorMaximized
                ? 'flex-1'
                : isBottomDock
                  ? 'w-full shrink-0 border-t border-border'
                  : 'warren-side-panel-enter h-full shrink-0 border-l border-border',
            )}
          >
            {!inspectorMaximized && isBottomDock && (
              <InspectorResizeHandle
                controls="warren-inspector-pane"
                value={effectiveInspectorHeight}
                defaultValue={INSPECTOR_HEIGHT.default}
                min={INSPECTOR_HEIGHT.min}
                max={() =>
                  computeMaxBottomInspectorHeight(stageContainerRef.current?.getBoundingClientRect().height ?? 0)
                }
                onResize={setInspectorHeight}
                onResizeEnd={persistInspectorHeight}
                onReset={() => {
                  setInspectorHeight(INSPECTOR_HEIGHT.default);
                  persistInspectorHeight(INSPECTOR_HEIGHT.default);
                }}
              />
            )}
            <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
              <EnvironmentInspector
                current={current}
                events={events}
                snapshot={snapshot}
                snapshotLoading={snapshotLoading}
                snapshotError={activeSnapshotError}
                consoleEntries={consoleEntries}
                networkEntries={networkEntries}
                netRules={netRules}
                netHits={netHits}
                onNetRuleToggle={(ruleId, enabled) => current && onNetRuleToggle(current.id, ruleId, enabled)}
                activeTab={activeInspectorTab}
                onTabChange={(tab) => {
                  setInspectorTab(tab);
                  if (tab === 'storage' && current) onReadCookies(current.id);
                }}
                onRefreshSnapshot={() => current && onRefreshSnapshot(current.id)}
                onRefreshCookies={() => current && onReadCookies(current.id)}
                cookies={cookies}
                cookiesLoading={cookiesLoading}
                cookiesError={cookiesError}
                pluginTabs={pluginTabs}
                environmentId={current?.id}
                space={activeSpaceId}
                activeTabId={activeTabId}
                documentVersion={activeTabDocumentVersion}
                pageKey={activePageKey}
                layoutMode={spaceLayoutMode}
                url={currentUrl}
                onOpenPluginPage={(pluginId, surfaceId) => openPluginPage(pluginId, surfaceId)}
                dock={inspectorDock}
                onToggleDock={() => handleInspectorDockChange(isBottomDock ? 'right' : 'bottom')}
                maximized={inspectorMaximized}
                onToggleMaximize={() => setInspectorMaximized((prev) => !prev)}
                onClose={closeInspector}
              />
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
