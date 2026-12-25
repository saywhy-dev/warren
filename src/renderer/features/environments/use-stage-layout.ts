import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { hostEnvApi } from '@/lib/host-bridge';
import {
  computeBottomVerticalBudget,
  computeThreeColumnHorizontalBudget,
  MAIN_STAGE_MIN_WIDTH,
  MIN_BOTTOM_DEVTOOLS_HEIGHT,
  shouldExcludeRightPanels,
} from '@/state/workbench-layout';
import type { InspectorDockMode } from '@/state/navigation-store';
import { isDockedDevToolsMode } from '@shared/devtools-layout';
import type { DevToolsDockMode, ShieldDockAnchor } from '@shared/types';

const INSPECTOR_WIDTH_KEY = 'warren.inspector.width';
export const INSPECTOR_WIDTH = { default: 360, min: 280, max: 560 } as const;
const INSPECTOR_HEIGHT_KEY = 'warren.inspector.height';
export const INSPECTOR_HEIGHT = { default: 300, min: 180 } as const;
const EXCLUSIVITY_HINT_COUNT_KEY = 'warren.panelExclusivityHintCount';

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

interface UseStageLayoutOptions {
  stageRef: RefObject<HTMLDivElement | null>;
  stageContainerRef: RefObject<HTMLDivElement | null>;
  running: boolean;
  splitActive: boolean;
  inspectorOpen: boolean;
  inspectorDock: InspectorDockMode;
  inspectorMaximized: boolean;
  devToolsState: { open: boolean; dock: DevToolsDockMode; size: number };
  maxRightInspectorWidth?: number;
  onRightInspectorWidthChange?: (width: number) => void;
  onInspectorMaximizedChange?: (maximized: boolean) => void;
  onDevToolsDockedChange?: (docked: boolean) => void;
}

/**
 * 舞台尺寸与面板布局持久化 Hook：
 * 管理检查器宽高 `localStorage` 读写、容器 ResizeObserver 测量、水平/垂直预算计算与独占互斥提示条。
 */
export function useStageLayout({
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
}: UseStageLayoutOptions) {
  const isBottomDock = inspectorDock === 'bottom';
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [stageContainerWidth, setStageContainerWidth] = useState(0);
  const [stageContainerHeight, setStageContainerHeight] = useState(0);
  const [inspectorWidth, setInspectorWidth] = useState(readInitialInspectorWidth);
  const [inspectorHeight, setInspectorHeight] = useState(readInitialInspectorHeight);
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
  const rightInspectorBudgetMax = Math.min(
    INSPECTOR_WIDTH.max,
    propRightMax ?? INSPECTOR_WIDTH.max,
    containerRightMax ?? INSPECTOR_WIDTH.max,
  );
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
  }, [stageContainerRef]);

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
    [stageContainerRef, devToolsState.dock, devToolsState.size, inspectorDock],
  );

  return {
    isBottomDock,
    stageSize,
    setInspectorWidth,
    setInspectorHeight,
    persistInspectorWidth,
    persistInspectorHeight,
    rightInspectorBudgetMax,
    effectiveInspectorWidth,
    effectiveInspectorHeight,
    bottomVerticalBudget,
    computeMaxBottomInspectorHeight,
    exclusivityNotice,
    showExclusivityNotice,
    dismissExclusivityNotice,
    shouldExcludeRight,
  };
}
