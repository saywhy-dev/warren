import type { DevToolsDockMode } from '../../shared/types.ts';

export const MIN_PAGE_WIDTH_FOR_DUAL_RIGHT = 520;
export const COMPACT_STAGE_WIDTH_THRESHOLD = 1120;
/** 1024px 三栏窗口下强制保障的最小主舞台宽度，防止侧栏 + 右侧工作台把网页挤成不可用窄条。 */
export const MAIN_STAGE_MIN_WIDTH = 420;
export const MIN_PAGE_HEIGHT_FOR_DUAL_BOTTOM = 160;
export const MIN_BOTTOM_INSPECTOR_HEIGHT = 180;
export const MIN_BOTTOM_DEVTOOLS_HEIGHT = 180;
export const DEFAULT_BOTTOM_DEVTOOLS_GAP = 6;

export interface RightPanelBudgetInput {
  stageContainerWidth: number;
  inspectorWidth: number;
  inspectorDock?: 'bottom' | 'right';
  devToolsDock: DevToolsDockMode;
  devToolsSize: number;
}

/**
 * 检查器与原生 Chrome DevTools（右侧停靠）互斥裁决：
 * - 检查器默认底部停靠（`inspectorDock === 'bottom'` 或未传入）时，与右侧 DevTools 默认和平共存，不触发互斥；
 * - DevTools 停靠在底部（`bottom`）或独立窗口（`detach`）时也允许自由并存；
 * - 仅当检查器与 DevTools 同时停靠右侧（`right`）且主舞台偏窄或网页剩余宽度低于 520px 时自动互斥，开一收一。
 */
export function shouldExcludeRightPanels(input: RightPanelBudgetInput): boolean {
  const inspectorDock = input.inspectorDock ?? 'bottom';
  if (inspectorDock !== 'right') return false;
  if (input.devToolsDock !== 'right') return false;
  if (!Number.isFinite(input.stageContainerWidth) || input.stageContainerWidth <= 0) return true;
  if (input.stageContainerWidth < COMPACT_STAGE_WIDTH_THRESHOLD) return true;
  return input.stageContainerWidth - input.inspectorWidth - input.devToolsSize < MIN_PAGE_WIDTH_FOR_DUAL_RIGHT;
}

export interface ThreeColumnBudgetInput {
  windowWidth: number;
  sidebarWidth: number;
  rightPanelWidth: number;
  minRightPanelWidth?: number;
  minStageWidth?: number;
}

export interface ThreeColumnBudgetResult {
  stageWidth: number;
  rightPanelWidth: number;
  fitsWithoutOverflow: boolean;
}

/**
 * 三栏（左侧环境轨 + 主舞台 + 右侧工作台/DevTools）水平预算计算：
 * 优先保证主舞台不低于 `MAIN_STAGE_MIN_WIDTH`（420px），自动夹紧右侧面板上限并反馈是否溢出。
 */
export function computeThreeColumnHorizontalBudget(input: ThreeColumnBudgetInput): ThreeColumnBudgetResult {
  const minStage = Math.max(0, input.minStageWidth ?? MAIN_STAGE_MIN_WIDTH);
  const minRight = Math.max(0, input.minRightPanelWidth ?? 0);
  const total = Number.isFinite(input.windowWidth) && input.windowWidth > 0 ? Math.floor(input.windowWidth) : 0;
  const sidebar = Number.isFinite(input.sidebarWidth) && input.sidebarWidth > 0 ? Math.floor(input.sidebarWidth) : 0;
  const requestedRight =
    Number.isFinite(input.rightPanelWidth) && input.rightPanelWidth > 0 ? Math.floor(input.rightPanelWidth) : 0;

  const availableAfterSidebar = Math.max(0, total - sidebar);
  if (requestedRight <= 0) {
    return {
      stageWidth: availableAfterSidebar,
      rightPanelWidth: 0,
      fitsWithoutOverflow: availableAfterSidebar >= minStage,
    };
  }
  const maxRight = Math.max(0, availableAfterSidebar - minStage);
  const rightPanelWidth = Math.min(requestedRight, maxRight);
  const stageWidth = Math.max(0, availableAfterSidebar - rightPanelWidth);
  return {
    stageWidth,
    rightPanelWidth,
    fitsWithoutOverflow: stageWidth >= minStage && rightPanelWidth >= minRight,
  };
}

export interface BottomVerticalBudgetInput {
  stageContainerHeight: number;
  inspectorOpen: boolean;
  inspectorDock?: 'bottom' | 'right';
  inspectorHeight: number;
  devToolsOpen: boolean;
  devToolsDock: DevToolsDockMode;
  devToolsHeight: number;
  minPageHeight?: number;
  minInspectorHeight?: number;
  minDevToolsHeight?: number;
  devToolsGap?: number;
}

export interface BottomVerticalBudgetResult {
  pageHeight: number;
  inspectorHeight: number;
  devToolsHeight: number;
  /** 容器过矮、无法同时按最小高度容纳网页与底部面板时为 true。 */
  overflow: boolean;
}

/**
 * 底部工作台检查器 + 底部停靠 DevTools 共享垂直预算计算：
 * - 始终优先保护网页可视区不低于 `minPageHeight`（默认 160px）；
 * - 当底部检查器与底部 DevTools 同开且申请总高超出共享配额时，在各自最小高度基础上按余量比例缩放；
 * - 当容器高度连 `minPage + minInspector + minDevTools + gap` 都不够时标记 `overflow: true` 并安全压缩，绝不把网页压成 0px。
 */
export function computeBottomVerticalBudget(input: BottomVerticalBudgetInput): BottomVerticalBudgetResult {
  const total =
    Number.isFinite(input.stageContainerHeight) && input.stageContainerHeight > 0
      ? Math.floor(input.stageContainerHeight)
      : 0;
  if (total <= 0) {
    return { pageHeight: 0, inspectorHeight: 0, devToolsHeight: 0, overflow: true };
  }

  const minPage = Math.max(0, input.minPageHeight ?? MIN_PAGE_HEIGHT_FOR_DUAL_BOTTOM);
  const minInspector = Math.max(0, input.minInspectorHeight ?? MIN_BOTTOM_INSPECTOR_HEIGHT);
  const minDevTools = Math.max(0, input.minDevToolsHeight ?? MIN_BOTTOM_DEVTOOLS_HEIGHT);
  const gap = Math.max(0, input.devToolsGap ?? DEFAULT_BOTTOM_DEVTOOLS_GAP);

  const hasBottomInspector = input.inspectorOpen && (input.inspectorDock ?? 'bottom') === 'bottom';
  const hasBottomDevTools = input.devToolsOpen && input.devToolsDock === 'bottom';

  const reqInspector =
    Number.isFinite(input.inspectorHeight) && input.inspectorHeight > 0 ? Math.floor(input.inspectorHeight) : 0;
  const reqDevTools =
    Number.isFinite(input.devToolsHeight) && input.devToolsHeight > 0 ? Math.floor(input.devToolsHeight) : 0;

  if (!hasBottomInspector && !hasBottomDevTools) {
    return { pageHeight: total, inspectorHeight: 0, devToolsHeight: 0, overflow: total < minPage };
  }

  if (hasBottomInspector && !hasBottomDevTools) {
    const maxInspector = Math.max(0, total - minPage);
    const inspectorHeight = Math.min(Math.max(minInspector, reqInspector), maxInspector);
    return {
      pageHeight: Math.max(0, total - inspectorHeight),
      inspectorHeight,
      devToolsHeight: 0,
      overflow: maxInspector < minInspector,
    };
  }

  if (!hasBottomInspector && hasBottomDevTools) {
    const usable = Math.max(0, total - gap);
    const maxDevTools = Math.max(0, usable - minPage);
    const devToolsHeight = Math.min(Math.max(minDevTools, reqDevTools), maxDevTools);
    return {
      pageHeight: Math.max(0, usable - devToolsHeight),
      inspectorHeight: 0,
      devToolsHeight,
      overflow: maxDevTools < minDevTools,
    };
  }

  // 双底栏同时打开：共享 `total - minPage - gap` 的垂直配额
  const usable = Math.max(0, total - gap);
  const sharedBudget = Math.max(0, usable - minPage);
  const minCombined = minInspector + minDevTools;

  if (sharedBudget < minCombined) {
    const inspectorShare = minCombined > 0 ? Math.floor((sharedBudget * minInspector) / minCombined) : 0;
    const devToolsShare = Math.max(0, sharedBudget - inspectorShare);
    return {
      pageHeight: Math.max(0, usable - inspectorShare - devToolsShare),
      inspectorHeight: inspectorShare,
      devToolsHeight: devToolsShare,
      overflow: true,
    };
  }

  const wantInspector = Math.max(minInspector, reqInspector);
  const wantDevTools = Math.max(minDevTools, reqDevTools);
  if (wantInspector + wantDevTools <= sharedBudget) {
    return {
      pageHeight: Math.max(0, usable - wantInspector - wantDevTools),
      inspectorHeight: wantInspector,
      devToolsHeight: wantDevTools,
      overflow: false,
    };
  }

  const surplus = sharedBudget - minCombined;
  const extraInspector = wantInspector - minInspector;
  const extraDevTools = wantDevTools - minDevTools;
  const extraSum = extraInspector + extraDevTools;
  const allocatedInspectorExtra = extraSum > 0 ? Math.floor((surplus * extraInspector) / extraSum) : 0;
  const allocatedDevToolsExtra = surplus - allocatedInspectorExtra;

  const inspectorHeight = minInspector + allocatedInspectorExtra;
  const devToolsHeight = minDevTools + allocatedDevToolsExtra;
  return {
    pageHeight: Math.max(0, usable - inspectorHeight - devToolsHeight),
    inspectorHeight,
    devToolsHeight,
    overflow: false,
  };
}
