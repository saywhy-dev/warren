import { Suspense, lazy, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { toast } from 'sonner';
import { AppTitlebar } from '@/app/app-titlebar';
import { PluginSurfaceHost } from '@/app/plugin-surfaces';
import { PanelResizer } from '@/components/ui/panel-resizer';
import { SidebarProvider } from '@/components/ui/sidebar';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { DirtyHibernateDialog } from '@/features/environments/dirty-hibernate-dialog';
import { EnvironmentFleetWall, type FleetWallViewState } from '@/features/environments/environment-fleet-wall';
import { EnvironmentSidebar } from '@/features/environments/environment-sidebar';
import { EnvironmentStage } from '@/features/environments/environment-stage';
import { usePluginBadges } from '@/lib/plugin-badges';
import { cn, isImeEvent } from '@/lib/utils';
import { environmentActions, useEnvironmentState } from '@/state/environment-store';
import {
  openEnvironments,
  openPluginPage,
  openSettings,
  requestPluginInspector,
  requestPluginPopover,
  setInspectorOpen,
  setInspectorTab,
  setSettingsSection,
  toggleFleetWall,
  toggleSettings,
  useNavigationState,
  type SettingsSection,
} from '@/state/navigation-store';
import { pluginActions, usePluginState } from '@/state/plugin-store';
import { configureTelemetryTarget, telemetryActions, useTelemetryState } from '@/state/telemetry-store';
import { computeThreeColumnHorizontalBudget, MAIN_STAGE_MIN_WIDTH } from '@/state/workbench-layout';
import type {
  NavigationAction,
  OverlayCommandBarResult,
  PageKey,
  SpaceId,
  SpaceLayoutMode,
  TabRef,
} from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

const SettingsPage = lazy(() => import('@/features/settings/settings-page').then((m) => ({ default: m.SettingsPage })));

/**
 * 统一缎面外壳双态常驻左环境轨几何阶梯：
 * - expanded：默认 232px（可拖拽 176–360px，双击复位）
 * - compact：62px 紧凑图标轨道（拖拽越过 102px 迟滞吸附，拖出 112px 弹回展开）
 */
const SIDEBAR_WIDTH = {
  default: 232,
  min: 176,
  max: 360,
  compact: 62,
  collapseThreshold: 102,
  expandThreshold: 112,
  autoCompactViewport: 920,
} as const;

const SIDEBAR_WIDTH_KEY = 'warren.sidebar.width';
const SIDEBAR_COMPACT_KEY = 'warren.sidebar.compact';
const SPLIT_MIN_WIDTH = 960;
const RIGHT_INSPECTOR_MIN_WIDTH = 280;
const RIGHT_INSPECTOR_DEFAULT_WIDTH = 360;

type SidebarMode = 'expanded' | 'compact';

function readInitialSidebarWidth(): number {
  try {
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(saved) && saved >= SIDEBAR_WIDTH.min && saved <= SIDEBAR_WIDTH.max) {
      return Math.round(saved);
    }
  } catch (err) {
    console.warn('[warren] read sidebar width failed:', err instanceof Error ? err.message : String(err));
  }
  return SIDEBAR_WIDTH.default;
}

function readInitialSidebarCompact(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COMPACT_KEY) === '1';
  } catch (err) {
    console.warn('[warren] read sidebar compact failed:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

export function App() {
  const {
    environments,
    groups,
    events,
    selected,
    ready: environmentsReady,
    error: environmentsError,
    pendingDirtyHibernate,
    activeDemoResult,
  } = useEnvironmentState();
  const { plugins, settings, registry, loadError: pluginLoadError } = usePluginState();
  const { route, settingsSection, requestedPage, inspectorOpen, inspectorTab, inspectorDock } = useNavigationState();
  const telemetry = useTelemetryState();
  const pluginBadges = usePluginBadges();

  const [sidebarWidth, setSidebarWidth] = useState<number>(readInitialSidebarWidth);
  const [sidebarCompactPref, setSidebarCompactPref] = useState<boolean>(readInitialSidebarCompact);
  const [windowWidth, setWindowWidth] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 0,
  );
  const [autoCompact, setAutoCompact] = useState<boolean>(
    () =>
      typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth < SIDEBAR_WIDTH.autoCompactViewport,
  );
  const [rightInspectorWidth, setRightInspectorWidth] = useState<number>(0);
  const [sidebarSearchFocusToken, setSidebarSearchFocusToken] = useState(0);
  const [inspectorMaximized, setInspectorMaximized] = useState(false);
  const [dirtyDialogBusy, setDirtyDialogBusy] = useState(false);
  const [spaceLayoutMode, setSpaceLayoutMode] = useState<SpaceLayoutMode>('single');
  const [stageWidth, setStageWidth] = useState(0);
  const [devToolsDocked, setDevToolsDocked] = useState(false);
  const [fleetViewState, setFleetViewState] = useState<FleetWallViewState>({
    filter: 'all',
    query: '',
    inactiveExpanded: true,
    scrollTop: 0,
    focusedEnvId: null,
  });

  const stageRef = useRef<HTMLDivElement>(null);
  const personStageRef = useRef<HTMLDivElement>(null);
  const agentStageRef = useRef<HTMLDivElement>(null);
  const workbenchCardRef = useRef<HTMLDivElement>(null);
  const workbenchGridRef = useRef<HTMLDivElement>(null);
  const prevLayoutModeRef = useRef<SpaceLayoutMode>('single');
  const layoutSyncSeqRef = useRef(0);
  const layoutSyncPromiseRef = useRef<Promise<SpaceLayoutMode | undefined>>(Promise.resolve(undefined));
  const pendingSelectPromiseRef = useRef<Promise<void>>(Promise.resolve());
  const lastShortcutRef = useRef<{ name: 'toggleSplit' | 'fleetWall'; at: number } | undefined>(undefined);
  const canSplitRef = useRef(false);
  const openInspectorHandlerRef = useRef<((tab?: string, targetEnvId?: string) => void) | null>(null);
  const registerOpenInspector = useCallback((handler: ((tab?: string, targetEnvId?: string) => void) | null) => {
    openInspectorHandlerRef.current = handler;
  }, []);

  // 窄窗口自动降为 62px 紧凑图标轨道，并同步窗口宽度以保障三栏水平预算
  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth <= 0) return;
      setWindowWidth(window.innerWidth);
      setAutoCompact(window.innerWidth < SIDEBAR_WIDTH.autoCompactViewport);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const persistSidebarWidth = useCallback((nextWidth: number) => {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(nextWidth)));
    } catch (err) {
      console.warn('[warren] persist sidebar width failed:', err instanceof Error ? err.message : String(err));
    }
  }, []);

  const setSidebarCompact = useCallback((nextCompact: boolean) => {
    setSidebarCompactPref(nextCompact);
    try {
      localStorage.setItem(SIDEBAR_COMPACT_KEY, nextCompact ? '1' : '0');
    } catch (err) {
      console.warn('[warren] persist sidebar compact failed:', err instanceof Error ? err.message : String(err));
    }
  }, []);

  // 插件面被停用 / 卸载后就不该再算「当前视图」——派生出来，不用 effect 去清 state
  const activePluginPage =
    route === 'pluginPage' && requestedPage
      ? registry.railPages.find(
          (page) => page.pluginId === requestedPage.pluginId && page.id === requestedPage.surfaceId,
        )
      : undefined;

  const settingsOpen = route === 'settings';
  const fleetOpen = route === 'fleet';
  const effectiveRoute = settingsOpen
    ? 'settings'
    : fleetOpen
      ? 'fleet'
      : activePluginPage
        ? 'pluginPage'
        : 'environments';
  const stageReplaced = effectiveRoute !== 'environments';

  const rightInspectorActive = !stageReplaced && inspectorOpen && inspectorDock === 'right' && !inspectorMaximized;
  const requestedRightPanelWidth = rightInspectorActive
    ? rightInspectorWidth > 0
      ? rightInspectorWidth
      : RIGHT_INSPECTOR_DEFAULT_WIDTH
    : 0;
  const effectiveMaxSidebarWidth =
    windowWidth > 0
      ? Math.max(
          SIDEBAR_WIDTH.min,
          Math.min(
            SIDEBAR_WIDTH.max,
            windowWidth - MAIN_STAGE_MIN_WIDTH - (rightInspectorActive ? RIGHT_INSPECTOR_MIN_WIDTH : 0),
          ),
        )
      : SIDEBAR_WIDTH.max;

  const sidebarMode: SidebarMode = sidebarCompactPref || autoCompact ? 'compact' : 'expanded';
  const clampedSidebarWidth = Math.min(sidebarWidth, effectiveMaxSidebarWidth);
  const leftPanelPx = sidebarMode === 'compact' ? SIDEBAR_WIDTH.compact : clampedSidebarWidth;

  const horizontalBudget =
    windowWidth > 0
      ? computeThreeColumnHorizontalBudget({
          windowWidth,
          sidebarWidth: leftPanelPx,
          rightPanelWidth: requestedRightPanelWidth,
          minRightPanelWidth: rightInspectorActive ? RIGHT_INSPECTOR_MIN_WIDTH : 0,
          minStageWidth: MAIN_STAGE_MIN_WIDTH,
        })
      : null;

  const maxRightInspectorWidth =
    windowWidth > 0 ? Math.max(0, windowWidth - leftPanelPx - MAIN_STAGE_MIN_WIDTH) : undefined;

  const current = environments.find((env) => env.id === selected);
  const running = current?.status === 'running';
  const rawActiveSpaceId: SpaceId = current?.activeSpaceId ?? 'person';

  const runningKey = `${selected ?? ''}:${running ? 1 : 0}`;
  const [prevRunningKey, setPrevRunningKey] = useState(runningKey);
  if (prevRunningKey !== runningKey) {
    setPrevRunningKey(runningKey);
    if (!running && spaceLayoutMode === 'split') {
      setSpaceLayoutMode('single');
    }
  }

  const effectiveStageWidth = stageWidth > 0 ? stageWidth : typeof window !== 'undefined' ? window.innerWidth : 0;
  const splitBlockedByWidth = effectiveStageWidth > 0 && effectiveStageWidth < SPLIT_MIN_WIDTH;
  const canSplit = Boolean(running) && !splitBlockedByWidth && !devToolsDocked;
  const splitDisabledReason = !running
    ? '请先启动环境'
    : devToolsDocked
      ? '停靠 DevTools 时暂不可用双面同屏'
      : '窗口宽度 ≥960px 可启用双面同屏';
  const effectiveLayoutMode: SpaceLayoutMode = spaceLayoutMode === 'split' && canSplit && running ? 'split' : 'single';

  // 双面同屏时顶栏标签与地址栏锚定「我的空间」，不随 Agent 托管锁死左侧人工操作
  const activeSpaceId: SpaceId = effectiveLayoutMode === 'split' ? 'person' : rawActiveSpaceId;
  const activeSpace = (current?.spaces ?? []).find((space) => space.id === activeSpaceId);
  const tabs = activeSpace?.tabs ?? (activeSpaceId === rawActiveSpaceId ? current?.tabs : undefined) ?? [];
  const activeTabId =
    activeSpace?.activeTabId ?? (activeSpaceId === rawActiveSpaceId ? current?.activeTabId : undefined);
  const activeTab =
    activeSpace?.tabs.find((tab) => tab.id === activeTabId) ??
    (activeSpaceId === rawActiveSpaceId ? current?.tabs?.find((tab) => tab.id === activeTabId) : undefined) ??
    activeSpace?.tabs[0];
  const activeTabDocumentVersion = activeTab?.documentVersion;
  const activePageKey: PageKey | undefined =
    current && activeTabId
      ? {
          envId: current.id,
          ...(current.runtime?.runId ? { runId: current.runtime.runId } : {}),
          spaceId: activeSpaceId,
          tabId: activeTabId,
          documentVersion: activeTabDocumentVersion ?? 1,
        }
      : undefined;
  const locked =
    activeSpaceId === 'agent' &&
    (activeSpace?.owner === 'agent' || Boolean(activeSpace?.agentSession?.active ?? current?.agentSession?.active));
  const canNavigate = Boolean(running) && !locked;

  useEffect(() => {
    canSplitRef.current = canSplit && Boolean(running);
  }, [canSplit, running]);

  const handleDevToolsDockedChange = useCallback((docked: boolean) => {
    setDevToolsDocked(docked);
    if (docked) {
      setSpaceLayoutMode((prev) => (prev === 'split' ? 'single' : prev));
    }
  }, []);

  const isDuplicateShortcut = useCallback((name: 'toggleSplit' | 'fleetWall') => {
    const now = Date.now();
    const prev = lastShortcutRef.current;
    if (prev && prev.name === name && now - prev.at < 80) return true;
    lastShortcutRef.current = { name, at: now };
    return false;
  }, []);

  const handleToggleSplit = useCallback(() => {
    if (effectiveRoute !== 'environments') openEnvironments();
    if (effectiveLayoutMode === 'split') {
      setSpaceLayoutMode('single');
      return;
    }
    if (!canSplit) {
      toast.info(splitDisabledReason);
      return;
    }
    setSpaceLayoutMode('split');
  }, [effectiveRoute, effectiveLayoutMode, canSplit, splitDisabledReason]);

  const handleToggleSplitShortcut = useCallback(() => {
    if (isDuplicateShortcut('toggleSplit')) return;
    handleToggleSplit();
  }, [isDuplicateShortcut, handleToggleSplit]);

  const handleFleetShortcut = useCallback(() => {
    if (isDuplicateShortcut('fleetWall')) return;
    toggleFleetWall();
  }, [isDuplicateShortcut]);

  const openCommandBar = useCallback(() => {
    void hostEnvApi.openOverlay<OverlayCommandBarResult | null>({ kind: 'command-bar' }).then((result) => {
      if (result?.command === 'openSettings') {
        openSettings(result.section as SettingsSection | undefined);
      } else if (result?.command === 'openPluginPage' && result.pluginId && result.surfaceId) {
        openPluginPage(result.pluginId, result.surfaceId);
      } else if (result?.command === 'openPluginPopover' && result.pluginId && result.surfaceId) {
        openEnvironments();
        requestPluginPopover(result.pluginId, result.surfaceId);
      } else if (result?.command === 'openPluginInspectorTab' && result.pluginId && result.surfaceId) {
        openEnvironments();
        requestPluginInspector(result.pluginId, result.surfaceId);
      } else if (
        result?.command === 'pluginRunCommand' &&
        result.pluginId &&
        'pluginCommand' in result &&
        result.pluginCommand
      ) {
        void hostEnvApi
          .pluginRun(result.pluginId, result.pluginCommand, result.environmentId ?? selected)
          .catch((error) => {
            toast.error('插件动作执行失败', {
              description: error instanceof Error ? error.message : String(error),
            });
          });
      } else if (result?.command === 'triggerPluginCommandBarAction' && result.pluginId && result.surfaceId) {
        const action = registry.commandBarActions.find(
          (item) => item.pluginId === result.pluginId && item.id === result.surfaceId,
        );
        void Promise.resolve(action?.onTrigger?.(result.environmentId ?? selected)).catch((error) => {
          toast.error('插件动作执行失败', {
            description: error instanceof Error ? error.message : String(error),
          });
        });
      }
    });
  }, [registry.commandBarActions, selected]);

  // ⌘B 与按钮统一在 expanded (232px) ↔ compact (62px) 之间切换，永不丢失环境入口
  const toggleSidebar = useCallback(() => {
    if (sidebarMode === 'compact') {
      setAutoCompact(false);
      setSidebarCompact(false);
      return;
    }
    setSidebarCompact(true);
  }, [sidebarMode, setSidebarCompact]);

  const expandSidebarAndFocusSearch = useCallback(() => {
    setAutoCompact(false);
    setSidebarCompact(false);
    setSidebarSearchFocusToken((token) => token + 1);
  }, [setSidebarCompact]);

  useEffect(() => {
    return hostEnvApi.onPluginShortcut((payload) => {
      if (payload.kind !== 'commandBarAction') return;
      if (payload.command) {
        void hostEnvApi.pluginRun(payload.pluginId, payload.command, selected).catch((error) => {
          toast.error('插件动作执行失败', {
            description: error instanceof Error ? error.message : String(error),
          });
        });
        return;
      }
      const action = registry.commandBarActions.find(
        (item) => item.pluginId === payload.pluginId && item.id === payload.surfaceId,
      );
      void Promise.resolve(action?.onTrigger?.(selected)).catch((error) => {
        toast.error('插件动作执行失败', {
          description: error instanceof Error ? error.message : String(error),
        });
      });
    });
  }, [registry.commandBarActions, selected]);

  // ⌘K 全局命令栏 / ⌘\ 双面同屏 / ⌘E 实时巡检墙
  useEffect(() => {
    return hostEnvApi.onBrowserShortcut((shortcut) => {
      if (shortcut === 'commandBar') openCommandBar();
      else if (shortcut === 'toggleSplit') handleToggleSplitShortcut();
      else if (shortcut === 'fleetWall') handleFleetShortcut();
    });
  }, [openCommandBar, handleToggleSplitShortcut, handleFleetShortcut]);

  // 响应侧栏内存速览 Popover 的「打开完整内存面板」动作
  useEffect(() => {
    return hostEnvApi.onPopoverAction((event) => {
      if (event.id === 'memory-quick' && event.action === 'openMemoryPanel') {
        openSettings('memory');
      }
    });
  }, []);

  const selectEnvFromView = useCallback(
    (id: string) => {
      if (!id || id === selected) return;
      pendingSelectPromiseRef.current = environmentActions.select(id).then(() => undefined);
    },
    [selected],
  );

  // 响应原生 Agent 灵动岛「查看完整轨迹」：切回环境工作台并路由至统一检查器互斥打开逻辑
  useEffect(() => {
    return hostEnvApi.onOpenInspector((payload) => {
      if (payload.envId) {
        selectEnvFromView(payload.envId);
      }
      openEnvironments();
      const targetTab = payload.tab || 'events';
      if (openInspectorHandlerRef.current) {
        openInspectorHandlerRef.current(targetTab, payload.envId);
      } else {
        setInspectorTab(targetTab);
        setInspectorOpen(true);
      }
    });
  }, [selectEnvFromView]);

  // ⌘B / Ctrl+B 切换 expanded ↔ compact；⌘\ / Ctrl+\ 双面同屏兜底；⌘E / Ctrl+E 巡检墙兜底；插件全屏页/巡检墙按 Esc 返回环境工作台
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeEvent(event)) return;
      const target = event.target;
      const inEditable = Boolean(
        target instanceof Element &&
        target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="dialog"]'),
      );
      const isDarwin = hostEnvApi.platform === 'darwin';
      const primaryMod = isDarwin ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!inEditable && primaryMod && !event.shiftKey && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === 'b') {
          event.preventDefault();
          toggleSidebar();
          return;
        }
        if (key === '\\') {
          event.preventDefault();
          handleToggleSplitShortcut();
          return;
        }
        if (key === 'e') {
          event.preventDefault();
          handleFleetShortcut();
          return;
        }
      }
      if (event.key === 'Escape' && (activePluginPage || fleetOpen)) {
        if (inEditable) return;
        event.preventDefault();
        openEnvironments();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePluginPage, fleetOpen, toggleSidebar, handleToggleSplitShortcut, handleFleetShortcut]);

  /*
   * 主窗里的 DOM 模态（插件用 Dialog / AlertDialog）也走 portal 居中，同样会被原生视图盖住。
   * 侦测到打开就一起让开视图，否则弹窗「点了没反应」。
   */
  const [modalOpen, setModalOpen] = useState(false);
  useEffect(() => {
    const sync = () =>
      setModalOpen(
        Boolean(
          document.querySelector(
            '[data-slot="dialog-content"][data-open], [data-slot="alert-dialog-content"][data-open]',
          ),
        ),
      );
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ['data-open'],
    });
    sync();
    return () => observer.disconnect();
  }, []);

  // 全屏设置 / 巡检墙 / 插件页 / 检查器最大化 / 模态浮层时，隐藏原生 WebContentsView 避免压盖 DOM
  const hideNativeView = stageReplaced || inspectorMaximized || modalOpen;

  // 监测右侧舞台宽度：低于 960px 时自动回落单面模式，且拉宽后不再意外弹回双面
  useEffect(() => {
    const card = workbenchCardRef.current;
    if (!card) return;
    const syncWidth = () => {
      const width = Math.round(card.getBoundingClientRect().width);
      if (width > 0) {
        setStageWidth((prev) => (prev === width ? prev : width));
        if (width < SPLIT_MIN_WIDTH) {
          setSpaceLayoutMode((prev) => (prev === 'split' ? 'single' : prev));
        }
      }
    };
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(card);
    window.addEventListener('resize', syncWidth);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', syncWidth);
    };
  }, []);

  // 订阅主进程权威 spaceLayoutMode 广播，作废在途过期同步请求，确保原子对齐
  useEffect(() => {
    return hostEnvApi.onSpaceLayoutMode((mode) => {
      const next: SpaceLayoutMode = mode === 'split' ? 'split' : 'single';
      layoutSyncSeqRef.current += 1;
      prevLayoutModeRef.current = next;
      setSpaceLayoutMode(next);
    });
  }, []);

  // 仅在有效布局模式真正变化时同步给主进程；在途请求被新广播或新请求作废时丢弃过期校正，失败时回滚切换前状态
  useEffect(() => {
    if (prevLayoutModeRef.current === effectiveLayoutMode) return;
    const previous = prevLayoutModeRef.current;
    const requested = effectiveLayoutMode;
    const seq = ++layoutSyncSeqRef.current;
    prevLayoutModeRef.current = requested;
    const syncTask = hostEnvApi
      .setSpaceLayoutMode(requested)
      .then((res): SpaceLayoutMode | undefined => {
        if (seq !== layoutSyncSeqRef.current) return undefined;
        if (res && (res.mode === 'split' || res.mode === 'single') && res.mode !== requested) {
          prevLayoutModeRef.current = res.mode;
          setSpaceLayoutMode(res.mode);
          return res.mode;
        }
        return requested;
      })
      .catch((err): SpaceLayoutMode | undefined => {
        console.warn('[warren] setSpaceLayoutMode failed:', err instanceof Error ? err.message : String(err));
        if (seq !== layoutSyncSeqRef.current) return undefined;
        const rollback: SpaceLayoutMode = previous === 'split' && canSplitRef.current ? 'split' : 'single';
        prevLayoutModeRef.current = rollback;
        setSpaceLayoutMode(rollback);
        return rollback;
      });
    layoutSyncPromiseRef.current = syncTask;
  }, [effectiveLayoutMode]);

  /*
   * WebContentsView 是原生视图，不遵守 DOM 布局；把占位区的实际矩形实时报给主进程。
   * 切回浏览态时严格等待布局同步完成且拿到非 0×0 矩形完成上报后，才调用 setViewVisible(true)，杜绝旧坐标闪跳。
   */
  useEffect(() => {
    const grid = workbenchGridRef.current;
    if (hideNativeView) {
      void hostEnvApi.setViewVisible(false).catch((err) => {
        console.warn('[warren] setViewVisible(false) failed:', err instanceof Error ? err.message : String(err));
      });
      return;
    }

    let cancelled = false;
    let visibleNotified = false;
    const report = async (): Promise<boolean> => {
      if (effectiveLayoutMode === 'split') {
        const personNode = personStageRef.current;
        const agentNode = agentStageRef.current;
        if (!personNode || !agentNode) return false;
        const primaryRect = personNode.getBoundingClientRect();
        const secondaryRect = agentNode.getBoundingClientRect();
        if (
          primaryRect.width <= 0 ||
          primaryRect.height <= 0 ||
          secondaryRect.width <= 0 ||
          secondaryRect.height <= 0
        ) {
          return false;
        }
        try {
          await hostEnvApi.setSplitViewport({
            primary: {
              x: Math.round(primaryRect.x),
              y: Math.round(primaryRect.y),
              width: Math.round(primaryRect.width),
              height: Math.round(primaryRect.height),
            },
            secondary: {
              x: Math.round(secondaryRect.x),
              y: Math.round(secondaryRect.y),
              width: Math.round(secondaryRect.width),
              height: Math.round(secondaryRect.height),
            },
          });
          return true;
        } catch (err) {
          console.warn('[warren] setSplitViewport failed:', err instanceof Error ? err.message : String(err));
          return false;
        }
      }
      const node = stageRef.current;
      if (!node) return false;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      try {
        await hostEnvApi.setViewport({
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
        return true;
      } catch (err) {
        console.warn('[warren] setViewport failed:', err instanceof Error ? err.message : String(err));
        return false;
      }
    };

    const reportAndReveal = async (): Promise<void> => {
      await pendingSelectPromiseRef.current;
      const syncedMode = await layoutSyncPromiseRef.current;
      if (cancelled || (syncedMode && syncedMode !== effectiveLayoutMode)) return;
      const reported = await report();
      if (!cancelled && reported && !visibleNotified) {
        visibleNotified = true;
        void hostEnvApi.setViewVisible(true).catch((err) => {
          console.warn('[warren] setViewVisible(true) failed:', err instanceof Error ? err.message : String(err));
        });
      }
    };

    void reportAndReveal();
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      void reportAndReveal();
      raf2 = window.requestAnimationFrame(() => {
        void reportAndReveal();
      });
    });
    const observer = new ResizeObserver(() => {
      void reportAndReveal();
    });
    if (effectiveLayoutMode === 'split') {
      if (personStageRef.current) observer.observe(personStageRef.current);
      if (agentStageRef.current) observer.observe(agentStageRef.current);
    } else if (stageRef.current) {
      observer.observe(stageRef.current);
    }
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === grid && event.propertyName === 'grid-template-columns') {
        void reportAndReveal();
      }
    };
    const onResize = () => {
      void reportAndReveal();
    };
    grid?.addEventListener('transitionend', onTransitionEnd);
    window.addEventListener('resize', onResize);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
      observer.disconnect();
      grid?.removeEventListener('transitionend', onTransitionEnd);
      window.removeEventListener('resize', onResize);
    };
  }, [hideNativeView, leftPanelPx, effectiveLayoutMode, running]);

  // 将观测焦点同步给 TelemetryStore：收起检查器时完全停掉 1.5s 轮询
  useEffect(() => {
    configureTelemetryTarget({
      envId: selected,
      running: Boolean(running),
      space: activeSpaceId,
      activeTabId,
      documentVersion: activeTabDocumentVersion,
      inspectorOpen: !stageReplaced && inspectorOpen,
      inspectorTab,
    });
  }, [
    selected,
    running,
    activeSpaceId,
    activeTabId,
    activeTabDocumentVersion,
    stageReplaced,
    inspectorOpen,
    inspectorTab,
  ]);

  const liveTelemetry = telemetry.envId === selected && running ? telemetry : undefined;
  const consoleEntries = liveTelemetry?.logs ?? [];
  const networkEntries = liveTelemetry?.requests ?? [];
  const netRules = liveTelemetry?.rules ?? [];
  const netHits = liveTelemetry?.hits ?? [];
  const nav = liveTelemetry?.space === activeSpaceId ? liveTelemetry?.nav : undefined;
  const snapshot = telemetry.envId === selected ? telemetry.snapshot : undefined;
  const cookies = telemetry.envId === selected ? telemetry.cookies : undefined;
  const cookiesLoading = telemetry.envId === selected ? telemetry.cookiesLoading : false;
  const cookiesError = telemetry.envId === selected ? telemetry.cookiesError : undefined;

  const navigate = (action: NavigationAction) => {
    if (!current) return;
    void environmentActions.navigate(current.id, activeSpaceId, action);
  };

  /** 刷新指定标签（含普通刷新与强制刷新）：直调 `tab:reload` 原位刷新，绝不先切激活标签。 */
  const reloadTab = (ref: TabRef | undefined, hard: boolean) => {
    if (!current) return;
    const targetRef = ref ?? activeTabId;
    if (targetRef !== undefined) {
      const targetTab = tabs.find((tab) => tab.id === targetRef || tab.shortRef === targetRef);
      const options: { hard?: boolean; expectedDocumentVersion?: number } = {
        ...(hard ? { hard: true } : {}),
        ...(targetTab?.documentVersion !== undefined ? { expectedDocumentVersion: targetTab.documentVersion } : {}),
      };
      void environmentActions.tabReload(
        current.id,
        activeSpaceId,
        targetRef,
        Object.keys(options).length > 0 ? options : undefined,
      );
      return;
    }
    void environmentActions.navigate(current.id, activeSpaceId, { kind: hard ? 'hardReload' : 'reload' });
  };

  const shellStyle: CSSProperties = {
    '--sidebar-width': `${leftPanelPx}px`,
    '--left-panel-width': `${leftPanelPx}px`,
    ...(settings.compactTopbar
      ? {
          '--shell-top-row-height': '34px',
          '--shell-address-row-height': '38px',
        }
      : {}),
  } as CSSProperties;

  const showReplacedCompactDragBar = stageReplaced && sidebarMode === 'compact' && hostEnvApi.platform === 'darwin';

  return (
    <TooltipProvider>
      <SidebarProvider style={shellStyle} className="block h-svh min-h-0 w-full overflow-clip">
        <div
          ref={workbenchGridRef}
          data-slot="app-frame"
          data-sidebar-mode={sidebarMode}
          data-compact-topbar={settings.compactTopbar ? 'true' : 'false'}
          data-horizontal-budget-fits={horizontalBudget ? String(horizontalBudget.fitsWithoutOverflow) : undefined}
          className={cn(
            'grid h-full w-full min-w-0 overflow-clip bg-frame pr-[var(--shell-frame-lip)] pb-[var(--shell-frame-lip)] text-foreground select-none',
            'transition-[grid-template-columns] duration-[var(--panel-resize-duration)] ease-[var(--ease-panel)]',
          )}
          style={{
            gridTemplateColumns: 'var(--left-panel-width) 0px minmax(0, 1fr)',
          }}
        >
          {/* 常驻外层左环境轨：浏览、插件页与设置全态可见可交互 */}
          <div
            id="warren-sidebar-pane"
            data-slot="sidebar-pane"
            data-mode={sidebarMode}
            className="h-full min-h-0 min-w-0 overflow-hidden bg-sidebar pr-[var(--shell-frame-lip)]"
          >
            <EnvironmentSidebar
              environments={environments}
              groups={groups}
              selected={selected}
              ready={environmentsReady}
              loadError={environmentsError}
              onRetryLoad={() => void environmentActions.retryLoad()}
              activeRoute={effectiveRoute}
              railPages={registry.railPages}
              activePluginPage={activePluginPage}
              onSelect={(id) => {
                if (effectiveRoute !== 'environments') openEnvironments();
                selectEnvFromView(id);
              }}
              onStart={(id) => void environmentActions.start(id)}
              onStop={(id) => void environmentActions.stop(id)}
              onHibernate={(id) => void environmentActions.hibernate(id)}
              onTogglePin={(id, pinned, name) => void pluginActions.setEnvPinned(id, pinned, name)}
              onClearCache={(id) => void environmentActions.clearCache(id)}
              onRemove={(id) => void environmentActions.remove(id)}
              onTakeover={(id) => void environmentActions.takeover(id)}
              onRelease={(id) => void environmentActions.release(id)}
              onOpenCommandBar={openCommandBar}
              onToggleFleetWall={handleFleetShortcut}
              onOpenPluginPage={(pluginId, surfaceId) => {
                if (
                  effectiveRoute === 'pluginPage' &&
                  activePluginPage?.pluginId === pluginId &&
                  activePluginPage?.id === surfaceId
                ) {
                  openEnvironments();
                  return;
                }
                openPluginPage(pluginId, surfaceId);
              }}
              onOpenSettings={(section) => toggleSettings(section)}
              onRenameGroup={(id, name) => void environmentActions.renameGroup(id, name)}
              onRemoveGroup={(id) => void environmentActions.removeGroup(id)}
              onToggleGroup={(id, collapsed) => void environmentActions.toggleGroup(id, collapsed)}
              onMoveToGroup={(id, groupId) => void environmentActions.moveToGroup(id, groupId)}
              pluginActions={registry.envActions}
              onRunPluginAction={(pluginId, command, envId) => void pluginActions.runAction(pluginId, command, envId)}
              pluginBadges={pluginBadges}
              compact={sidebarMode === 'compact'}
              searchFocusToken={sidebarSearchFocusToken}
              onExpandFromCompact={expandSidebarAndFocusSearch}
              onToggleCompact={toggleSidebar}
            />
          </div>

          <PanelResizer
            label="调整环境侧栏宽度"
            controls="warren-sidebar-pane"
            direction="left"
            value={clampedSidebarWidth}
            defaultValue={SIDEBAR_WIDTH.default}
            min={SIDEBAR_WIDTH.min}
            max={effectiveMaxSidebarWidth}
            onResize={setSidebarWidth}
            onResizeEnd={persistSidebarWidth}
            onReset={() => {
              setAutoCompact(false);
              setSidebarCompact(false);
              setSidebarWidth(SIDEBAR_WIDTH.default);
              persistSidebarWidth(SIDEBAR_WIDTH.default);
            }}
            snap={{
              compactValue: SIDEBAR_WIDTH.compact,
              compact: sidebarMode === 'compact',
              collapseThreshold: SIDEBAR_WIDTH.collapseThreshold,
              expandThreshold: SIDEBAR_WIDTH.expandThreshold,
              onCompactChange: (nextCompact) => {
                if (!nextCompact) setAutoCompact(false);
                setSidebarCompact(nextCompact);
              },
            }}
          />

          {/* 右侧独立舞台列：浏览态为融合真 Tab 顶栏 + 圆角浏览卡片；全屏页只替换卡片内容 */}
          <div
            data-slot="stage-column"
            className={cn(
              'flex h-full min-h-0 min-w-0 flex-col overflow-hidden',
              stageReplaced && !showReplacedCompactDragBar && 'pt-[var(--shell-frame-lip)]',
            )}
          >
            {showReplacedCompactDragBar && (
              <div className="flex h-[var(--shell-top-row-height)] w-full shrink-0 pl-[18px]">
                <div
                  aria-hidden="true"
                  data-slot="replaced-stage-dragbar"
                  className="h-full min-w-0 flex-1 select-none [app-region:drag] [-webkit-app-region:drag]"
                />
              </div>
            )}
            {!stageReplaced && (
              <AppTitlebar
                environment={current}
                activeSpaceId={activeSpaceId}
                tabs={tabs}
                activeTabId={activeTabId}
                running={Boolean(running)}
                locked={locked}
                canNavigate={canNavigate}
                sidebarCompact={sidebarMode === 'compact'}
                splitActive={effectiveLayoutMode === 'split'}
                canSplit={canSplit}
                splitDisabledReason={splitDisabledReason}
                onSpaceSelect={(id, space) => {
                  if (effectiveLayoutMode === 'split') {
                    const seq = ++layoutSyncSeqRef.current;
                    prevLayoutModeRef.current = 'single';
                    setSpaceLayoutMode('single');
                    const selectTask = environmentActions
                      .selectSpace(id, space)
                      .then((ok): SpaceLayoutMode | undefined => {
                        if (!ok) {
                          if (seq === layoutSyncSeqRef.current && canSplitRef.current) {
                            prevLayoutModeRef.current = 'split';
                            setSpaceLayoutMode('split');
                            return 'split';
                          }
                          return undefined;
                        }
                        return 'single';
                      });
                    layoutSyncPromiseRef.current = selectTask;
                    return;
                  }
                  void environmentActions.selectSpace(id, space);
                }}
                onToggleSplit={handleToggleSplit}
                onTabSelect={(id, space, ref) => void environmentActions.tabSelect(id, space, ref)}
                onTabClose={(id, space, ref) => void environmentActions.tabClose(id, space, ref)}
                onTabCreate={(id, space) => void environmentActions.tabCreate(id, space)}
                onTabReload={(ref) => reloadTab(ref, false)}
                onTabHardReload={(ref) => reloadTab(ref, true)}
                onTabCloseOthers={(id, space, ref) => void environmentActions.tabCloseOthers(id, space, ref)}
                onTabCloseRight={(id, space, ref) => void environmentActions.tabCloseRight(id, space, ref)}
                onTabReorder={(id, space, from, to) => void environmentActions.tabReorder(id, space, from, to)}
                onTabToggleMute={(id, space, ref, muted) => void environmentActions.tabMute(id, space, ref, muted)}
                onTabSleep={(id, space, ref) => void environmentActions.tabSleep(id, space, ref)}
              />
            )}

            <div
              ref={workbenchCardRef}
              data-slot="workbench-card"
              className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--shell-card-radius)] border border-border bg-canvas"
            >
              <div
                className={cn(
                  'flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                  stageReplaced && 'invisible pointer-events-none',
                )}
                inert={stageReplaced}
              >
                <EnvironmentStage
                  current={current}
                  events={events}
                  snapshot={snapshot}
                  snapshotLoading={telemetry.snapshotLoading}
                  onRefreshSnapshot={(id) =>
                    void telemetryActions.readSnapshot(id, activeSpaceId, {
                      tabId: activeTabId,
                      documentVersion: activeTabDocumentVersion,
                    })
                  }
                  cookies={cookies}
                  cookiesLoading={cookiesLoading}
                  cookiesError={cookiesError}
                  onReadCookies={(id) => void telemetryActions.readCookies(id)}
                  consoleEntries={consoleEntries}
                  networkEntries={networkEntries}
                  netRules={netRules}
                  netHits={netHits}
                  onNetRuleToggle={(id, ruleId, enabled) => void telemetryActions.toggleNetRule(id, ruleId, enabled)}
                  stageRef={stageRef}
                  personStageRef={personStageRef}
                  agentStageRef={agentStageRef}
                  spaceLayoutMode={effectiveLayoutMode}
                  stageReplaced={stageReplaced}
                  ready={environmentsReady}
                  environmentCount={environments.length}
                  demoResult={activeDemoResult}
                  loadError={environmentsError}
                  onRetryLoad={() => void environmentActions.retryLoad()}
                  maxRightInspectorWidth={maxRightInspectorWidth}
                  onRightInspectorWidthChange={setRightInspectorWidth}
                  onInspectorMaximizedChange={setInspectorMaximized}
                  onDevToolsDockedChange={handleDevToolsDockedChange}
                  onExitSplit={() => setSpaceLayoutMode('single')}
                  onRegisterOpenInspector={registerOpenInspector}
                  onStart={(id) => void environmentActions.start(id)}
                  onStartAndNavigate={(id, space, url) => void environmentActions.startAndNavigate(id, space, url)}
                  onTabSelect={(id, space, ref) => void environmentActions.tabSelect(id, space, ref)}
                  onTabClose={(id, space, ref) => void environmentActions.tabClose(id, space, ref)}
                  onTabCreate={(id, space) => void environmentActions.tabCreate(id, space)}
                  onTabReopen={(id, space) => void environmentActions.tabReopen(id, space)}
                  onTakeover={(id, options) => {
                    void environmentActions.takeover(id, 'agent', options).then((ok) => {
                      if (ok && rawActiveSpaceId !== 'agent' && effectiveLayoutMode !== 'split') {
                        void environmentActions.selectSpace(id, 'agent');
                      }
                    });
                  }}
                  onRelease={(id) => void environmentActions.release(id)}
                  onFinishSession={(id) => void environmentActions.finishAgentSession(id)}
                  onApproveControl={(id) => void environmentActions.approveAgentControl(id)}
                  onRejectControl={(id) => void environmentActions.rejectAgentControl(id)}
                  onSelectSpace={(id, space) => void environmentActions.selectSpace(id, space)}
                  onCleanupDemo={(id) => void environmentActions.cleanupDemo(id)}
                  onDismissDemo={() => environmentActions.clearDemoBanner()}
                  isPinned={Boolean(current?.isPinned)}
                  onTogglePin={(id, pinned, name) => void pluginActions.setEnvPinned(id, pinned, name)}
                  nav={nav}
                  onNavigate={navigate}
                  pluginTabs={registry.inspectorTabs}
                  pluginPopovers={registry.popovers}
                  pluginStatusBadges={registry.statusBadges}
                  pluginRailPages={registry.railPages}
                />
              </div>

              {fleetOpen && (
                <div className="warren-page-enter absolute inset-0 z-20 flex min-h-0 flex-col bg-canvas">
                  <EnvironmentFleetWall
                    environments={environments}
                    selected={selected}
                    initialViewState={fleetViewState}
                    onViewStateChange={setFleetViewState}
                    onTogglePin={(id, pinned, name) => pluginActions.setEnvPinned(id, pinned, name)}
                    onOpenEnvironment={(id) => {
                      openEnvironments();
                      selectEnvFromView(id);
                    }}
                    onStart={(id) => void environmentActions.start(id)}
                    onHibernate={(id, options) => void environmentActions.hibernate(id, options)}
                    delegateDirtyConfirm
                    onTakeover={(id, options) => void environmentActions.takeover(id, 'agent', options)}
                    onViewAndTakeover={(id, options) => {
                      void environmentActions.takeover(id, 'agent', options).then(async (ok) => {
                        if (!ok) return;
                        selectEnvFromView(id);
                        await pendingSelectPromiseRef.current;
                        const targetEnv = environments.find((env) => env.id === id);
                        if (targetEnv?.activeSpaceId !== 'agent' && effectiveLayoutMode !== 'split') {
                          await environmentActions.selectSpace(id, 'agent');
                        }
                        openEnvironments();
                      });
                    }}
                    onRelease={(id) => void environmentActions.release(id)}
                    onApproveControl={(id) => void environmentActions.approveAgentControl(id)}
                    onRejectControl={(id) => void environmentActions.rejectAgentControl(id)}
                    onClose={openEnvironments}
                  />
                </div>
              )}

              {settingsOpen && (
                <div className="warren-page-enter absolute inset-0 z-20 flex min-h-0 flex-col bg-canvas">
                  <Suspense fallback={null}>
                    <SettingsPage
                      section={settingsSection}
                      onSectionChange={(next) => setSettingsSection(next as SettingsSection)}
                      onChanged={() => void pluginActions.refreshAll()}
                      onClose={openEnvironments}
                      pluginSections={registry.settingsSections}
                      pluginErrors={registry.errors}
                      pluginLoadError={pluginLoadError}
                      plugins={plugins}
                      environments={environments}
                      activeEnvironmentId={selected}
                      activeSpace={activeSpaceId}
                      activeTabId={activeTabId}
                      activeDocumentVersion={activeTabDocumentVersion}
                      activePageKey={activePageKey}
                      layoutMode={effectiveLayoutMode}
                    />
                  </Suspense>
                </div>
              )}

              {!settingsOpen && activePluginPage && (
                <div className="warren-page-enter absolute inset-0 z-20 h-full overflow-auto bg-canvas">
                  <PluginSurfaceHost
                    pluginId={activePluginPage.pluginId}
                    title={activePluginPage.title}
                    Component={activePluginPage.component}
                    props={{
                      pluginId: activePluginPage.pluginId,
                      environmentId: selected,
                      space: activeSpaceId,
                      tabId: activeTabId,
                      documentVersion: activeTabDocumentVersion,
                      pageKey: activePageKey,
                      layoutMode: effectiveLayoutMode,
                      url: nav?.url || current?.currentUrl || '',
                      openPluginPage: (surfaceId) =>
                        openPluginPage(activePluginPage.pluginId, surfaceId ?? activePluginPage.id),
                      openInspectorTab: (surfaceId) => {
                        const targetId =
                          surfaceId ?? registry.inspectorTabs.find((t) => t.pluginId === activePluginPage.pluginId)?.id;
                        if (!targetId) return;
                        openEnvironments();
                        requestPluginInspector(activePluginPage.pluginId, targetId);
                      },
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </SidebarProvider>

      <DirtyHibernateDialog
        target={pendingDirtyHibernate ?? null}
        busy={dirtyDialogBusy}
        onCancel={() => environmentActions.dismissDirtyHibernate()}
        onPin={async (target) => {
          setDirtyDialogBusy(true);
          try {
            const ok = await pluginActions.setEnvPinned(target.envId, true, target.envName);
            if (ok) environmentActions.dismissDirtyHibernate();
          } finally {
            setDirtyDialogBusy(false);
          }
        }}
        onDiscardAndHibernate={async (target) => {
          setDirtyDialogBusy(true);
          try {
            await environmentActions.hibernate(target.envId, {
              discardUnsaved: true,
              confirmToken: target.confirmToken,
            });
          } finally {
            setDirtyDialogBusy(false);
          }
        }}
      />

      <Toaster position="top-center" offset={{ top: 6 }} />
    </TooltipProvider>
  );
}
