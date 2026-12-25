import { useCallback, useEffect, useState, type RefObject } from 'react';
import { toast } from 'sonner';
import { hostEnvApi } from '@/lib/host-bridge';
import type { PluginCommandBarAction } from '@/lib/plugin-sdk-types';
import {
  openEnvironments,
  openPluginPage,
  openSettings,
  requestPluginInspector,
  requestPluginPopover,
  type SettingsSection,
} from '@/state/navigation-store';
import { computeThreeColumnHorizontalBudget, MAIN_STAGE_MIN_WIDTH } from '@/state/workbench-layout';
import type { Environment, OverlayCommandBarResult, PageKey, SpaceId, SpaceLayoutMode } from '@shared/types';

/**
 * 统一缎面外壳双态常驻左环境轨几何阶梯：
 * - expanded：默认 232px（可拖拽 176–360px，双击复位）
 * - compact：62px 紧凑图标轨道（拖拽越过 102px 迟滞吸附，拖出 112px 弹回展开）
 */
export const SIDEBAR_WIDTH = {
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

function dispatchCommandBarResult(
  result: OverlayCommandBarResult | null,
  commandBarActions: PluginCommandBarAction[],
  selected?: string,
): void {
  if (!result) return;
  if (result.command === 'openSettings') {
    openSettings(result.section as SettingsSection | undefined);
    return;
  }
  if (result.command === 'openPluginPage' && result.pluginId && result.surfaceId) {
    openPluginPage(result.pluginId, result.surfaceId);
    return;
  }
  if (result.command === 'openPluginPopover' && result.pluginId && result.surfaceId) {
    openEnvironments();
    requestPluginPopover(result.pluginId, result.surfaceId);
    return;
  }
  if (result.command === 'openPluginInspectorTab' && result.pluginId && result.surfaceId) {
    openEnvironments();
    requestPluginInspector(result.pluginId, result.surfaceId);
    return;
  }
  if (result.command === 'pluginRunCommand' && result.pluginId && 'pluginCommand' in result && result.pluginCommand) {
    void hostEnvApi
      .pluginRun(result.pluginId, result.pluginCommand, result.environmentId ?? selected)
      .catch((error) => {
        toast.error('插件动作执行失败', { description: error instanceof Error ? error.message : String(error) });
      });
    return;
  }
  if (result.command === 'triggerPluginCommandBarAction' && result.pluginId && result.surfaceId) {
    const action = commandBarActions.find((item) => item.pluginId === result.pluginId && item.id === result.surfaceId);
    void Promise.resolve(action?.onTrigger?.(result.environmentId ?? selected)).catch((error) => {
      toast.error('插件动作执行失败', { description: error instanceof Error ? error.message : String(error) });
    });
  }
}

export function computeShellBudget(opts: {
  stageReplaced: boolean;
  inspectorOpen: boolean;
  inspectorDock: string;
  inspectorMaximized: boolean;
  rightInspectorWidth: number;
  windowWidth: number;
  sidebarWidth: number;
  sidebarMode: SidebarMode;
}) {
  const rightInspectorActive =
    !opts.stageReplaced && opts.inspectorOpen && opts.inspectorDock === 'right' && !opts.inspectorMaximized;
  const requestedRightPanelWidth = rightInspectorActive ? opts.rightInspectorWidth || RIGHT_INSPECTOR_DEFAULT_WIDTH : 0;
  const effectiveMaxSidebarWidth =
    opts.windowWidth > 0
      ? Math.max(
          SIDEBAR_WIDTH.min,
          Math.min(
            SIDEBAR_WIDTH.max,
            opts.windowWidth - MAIN_STAGE_MIN_WIDTH - (rightInspectorActive ? RIGHT_INSPECTOR_MIN_WIDTH : 0),
          ),
        )
      : SIDEBAR_WIDTH.max;
  const clampedSidebarWidth = Math.min(opts.sidebarWidth, effectiveMaxSidebarWidth);
  const leftPanelPx = opts.sidebarMode === 'compact' ? SIDEBAR_WIDTH.compact : clampedSidebarWidth;
  const horizontalBudget =
    opts.windowWidth > 0
      ? computeThreeColumnHorizontalBudget({
          windowWidth: opts.windowWidth,
          sidebarWidth: leftPanelPx,
          rightPanelWidth: requestedRightPanelWidth,
          minRightPanelWidth: rightInspectorActive ? RIGHT_INSPECTOR_MIN_WIDTH : 0,
          minStageWidth: MAIN_STAGE_MIN_WIDTH,
        })
      : null;
  const maxRightInspectorWidth =
    opts.windowWidth > 0 ? Math.max(0, opts.windowWidth - leftPanelPx - MAIN_STAGE_MIN_WIDTH) : undefined;
  return { effectiveMaxSidebarWidth, clampedSidebarWidth, leftPanelPx, horizontalBudget, maxRightInspectorWidth };
}

export function deriveSplitState(
  current: Environment | undefined,
  stageWidth: number,
  devToolsDocked: boolean,
  spaceLayoutMode: SpaceLayoutMode,
) {
  const isRunning = current?.status === 'running';
  const effectiveStageWidth = stageWidth > 0 ? stageWidth : typeof window !== 'undefined' ? window.innerWidth : 0;
  const canSplit =
    Boolean(isRunning) && !(effectiveStageWidth > 0 && effectiveStageWidth < SPLIT_MIN_WIDTH) && !devToolsDocked;
  const splitDisabledReason = !isRunning
    ? '请先启动环境'
    : devToolsDocked
      ? '停靠 DevTools 时暂不可用双面同屏'
      : '窗口宽度 ≥960px 可启用双面同屏';
  const effectiveLayoutMode: SpaceLayoutMode = spaceLayoutMode === 'split' && canSplit ? 'split' : 'single';
  return { canSplit, splitDisabledReason, effectiveLayoutMode };
}

export function deriveAppRoute(
  route: string,
  requestedPage: { pluginId: string; surfaceId: string } | undefined,
  railPages: ReadonlyArray<{ pluginId: string; id: string; title: string; component: unknown }>,
) {
  const activePluginPage =
    route === 'pluginPage' && requestedPage
      ? railPages.find((page) => page.pluginId === requestedPage.pluginId && page.id === requestedPage.surfaceId)
      : undefined;
  const settingsOpen = route === 'settings';
  const fleetOpen = route === 'fleet';
  const effectiveRoute = (
    settingsOpen ? 'settings' : fleetOpen ? 'fleet' : activePluginPage ? 'pluginPage' : 'environments'
  ) as 'settings' | 'fleet' | 'pluginPage' | 'environments';
  return {
    activePluginPage,
    settingsOpen,
    fleetOpen,
    effectiveRoute,
    stageReplaced: effectiveRoute !== 'environments',
  };
}

export function deriveAppTarget(current: Environment | undefined, effectiveLayoutMode: SpaceLayoutMode) {
  const running = current?.status === 'running';
  const rawActiveSpaceId: SpaceId = current?.activeSpaceId ?? 'person';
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
  return {
    running,
    rawActiveSpaceId,
    activeSpaceId,
    tabs,
    activeTabId,
    activeTabDocumentVersion,
    activePageKey,
    locked,
    canNavigate: Boolean(running) && !locked,
  };
}

/**
 * 顶层侧栏持久化、窗口宽度追踪与命令栏分发 Hook。
 */
export function useAppShellState(commandBarActions: PluginCommandBarAction[], selected?: string) {
  const [sidebarWidth, setSidebarWidth] = useState<number>(readInitialSidebarWidth);
  const [sidebarCompactPref, setSidebarCompactPref] = useState<boolean>(readInitialSidebarCompact);
  const [windowWidth, setWindowWidth] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 0,
  );
  const [autoCompact, setAutoCompact] = useState<boolean>(
    () =>
      typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth < SIDEBAR_WIDTH.autoCompactViewport,
  );
  const [sidebarSearchFocusToken, setSidebarSearchFocusToken] = useState(0);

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

  const sidebarMode: SidebarMode = sidebarCompactPref || autoCompact ? 'compact' : 'expanded';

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

  const openCommandBar = useCallback(() => {
    void hostEnvApi.openOverlay<OverlayCommandBarResult | null>({ kind: 'command-bar' }).then((result) => {
      dispatchCommandBarResult(result, commandBarActions, selected);
    });
  }, [commandBarActions, selected]);

  return {
    sidebarWidth,
    setSidebarWidth,
    persistSidebarWidth,
    sidebarMode,
    setSidebarCompact,
    setAutoCompact,
    windowWidth,
    sidebarSearchFocusToken,
    toggleSidebar,
    expandSidebarAndFocusSearch,
    openCommandBar,
  };
}

interface UseNativeViewportSyncOptions {
  workbenchGridRef: RefObject<HTMLDivElement | null>;
  workbenchCardRef: RefObject<HTMLDivElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  personStageRef: RefObject<HTMLDivElement | null>;
  agentStageRef: RefObject<HTMLDivElement | null>;
  hideNativeView: boolean;
  leftPanelPx: number;
  effectiveLayoutMode: SpaceLayoutMode;
  running: boolean;
  canSplitRef: RefObject<boolean>;
  prevLayoutModeRef: RefObject<SpaceLayoutMode>;
  layoutSyncSeqRef: RefObject<number>;
  layoutSyncPromiseRef: RefObject<Promise<SpaceLayoutMode | undefined>>;
  pendingSelectPromiseRef: RefObject<Promise<void>>;
  setSpaceLayoutMode: (mode: SpaceLayoutMode | ((prev: SpaceLayoutMode) => SpaceLayoutMode)) => void;
  setStageWidth: (updater: (prev: number) => number) => void;
}

function toIntRect(rect: DOMRect) {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/**
 * 原生 WebContentsView 坐标与可见性同步 Hook：
 * - 监测舞台宽度回落单面；
 * - 订阅主进程权威 `spaceLayoutMode` 并防在途过期回写；
 * - 等待布局同步完成且拿到非 0×0 矩形后才调用 `setViewVisible(true)`，杜绝旧坐标闪跳。
 */
export function useNativeViewportSync({
  workbenchGridRef,
  workbenchCardRef,
  stageRef,
  personStageRef,
  agentStageRef,
  hideNativeView,
  leftPanelPx,
  effectiveLayoutMode,
  running,
  canSplitRef,
  prevLayoutModeRef,
  layoutSyncSeqRef,
  layoutSyncPromiseRef,
  pendingSelectPromiseRef,
  setSpaceLayoutMode,
  setStageWidth,
}: UseNativeViewportSyncOptions) {
  // 监测右侧舞台宽度：低于 960px 时自动回落单面模式，且拉宽后不再意外弹回双面
  useEffect(() => {
    const card = workbenchCardRef.current;
    if (!card) return;
    const syncWidth = () => {
      const width = Math.round(card.getBoundingClientRect().width);
      if (width > 0) {
        setStageWidth((prev) => (prev === width ? prev : width));
        if (width < SPLIT_MIN_WIDTH) setSpaceLayoutMode((prev) => (prev === 'split' ? 'single' : prev));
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
  }, [workbenchCardRef, setStageWidth, setSpaceLayoutMode]);

  // 订阅主进程权威 spaceLayoutMode 广播，作废在途过期同步请求，确保原子对齐
  useEffect(() => {
    return hostEnvApi.onSpaceLayoutMode((mode) => {
      const next: SpaceLayoutMode = mode === 'split' ? 'split' : 'single';
      layoutSyncSeqRef.current += 1;
      prevLayoutModeRef.current = next;
      setSpaceLayoutMode(next);
    });
  }, [layoutSyncSeqRef, prevLayoutModeRef, setSpaceLayoutMode]);

  // 仅在有效布局模式真正变化时同步给主进程；在途请求被新广播或新请求作废时丢弃过期校正，失败时回滚切换前状态
  useEffect(() => {
    if (prevLayoutModeRef.current === effectiveLayoutMode) return;
    const previous = prevLayoutModeRef.current;
    const requested = effectiveLayoutMode;
    const seq = ++layoutSyncSeqRef.current;
    prevLayoutModeRef.current = requested;
    layoutSyncPromiseRef.current = hostEnvApi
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
  }, [effectiveLayoutMode, prevLayoutModeRef, layoutSyncSeqRef, layoutSyncPromiseRef, canSplitRef, setSpaceLayoutMode]);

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
          await hostEnvApi.setSplitViewport({ primary: toIntRect(primaryRect), secondary: toIntRect(secondaryRect) });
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
        await hostEnvApi.setViewport(toIntRect(rect));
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
    const observer = new ResizeObserver(() => void reportAndReveal());
    if (effectiveLayoutMode === 'split') {
      if (personStageRef.current) observer.observe(personStageRef.current);
      if (agentStageRef.current) observer.observe(agentStageRef.current);
    } else if (stageRef.current) {
      observer.observe(stageRef.current);
    }
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === grid && event.propertyName === 'grid-template-columns') void reportAndReveal();
    };
    const onResize = () => void reportAndReveal();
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
  }, [
    workbenchGridRef,
    stageRef,
    personStageRef,
    agentStageRef,
    pendingSelectPromiseRef,
    layoutSyncPromiseRef,
    hideNativeView,
    leftPanelPx,
    effectiveLayoutMode,
    running,
  ]);
}
