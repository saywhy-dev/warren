import type { DevToolsDockMode } from '../../shared/types.ts';

export const MIN_PAGE_WIDTH_FOR_DUAL_RIGHT = 520;
export const COMPACT_STAGE_WIDTH_THRESHOLD = 1120;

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
