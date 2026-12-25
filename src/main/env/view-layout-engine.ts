/**
 * 视窗几何、分屏矩形钳位与分割手柄输入校验纯计算模块（零运行时 electron 依赖）。
 */
import type { DevToolsSplitterInput } from '../ui/devtools-host.ts';
import type { SplitViewportRects, ViewportPresetId, ViewportRect } from '../../shared/types.ts';
import { computeSimulatedPageBounds, type SimulatedPageLayout } from '../../shared/viewport-presets.ts';

/** 双面分屏面板标题栏固定高度（与渲染层 SplitStagePane h-7 = 28px 对齐）。 */
export const SPLIT_PANE_HEADER_HEIGHT = 28;

/** 校验矩形坐标与宽高均为有限值且宽高严格大于 0。 */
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

/** 校验并拷贝双面分屏矩形；任一侧非法时返回 undefined。 */
export function normalizeSplitRects(rects?: SplitViewportRects): SplitViewportRects | undefined {
  if (!rects || !isValidRect(rects.primary) || !isValidRect(rects.secondary)) return undefined;
  return {
    primary: { ...rects.primary },
    secondary: { ...rects.secondary },
  };
}

/** 渲染层尚未上报有效视口时，按窗口内容尺寸计算默认页面容器矩形。 */
export function computeFallbackPageContainer(winWidth: number, winHeight: number): ViewportRect {
  const x = Math.min(318, Math.max(0, Math.floor(winWidth * 0.25)));
  const y = Math.min(128, Math.max(0, Math.floor(winHeight * 0.15)));
  return {
    x,
    y,
    width: Math.max(200, winWidth - x - 6),
    height: Math.max(160, winHeight - y - 6),
  };
}

/** 按容器矩形计算默认左右对半双面槽位（自动扣除分栏标题栏高度）。 */
export function computeDefaultSplitRects(
  container: ViewportRect,
  gap = 6,
  headerHeight = SPLIT_PANE_HEADER_HEIGHT,
): SplitViewportRects {
  const half = Math.max(100, Math.floor((container.width - gap) / 2));
  const y = container.y + headerHeight;
  const height = Math.max(100, container.height - headerHeight);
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

/** 从双面左右槽位反推单面基线视口容器（恢复扣除过的标题栏高度）。 */
export function computeBaselineViewportFromSplit(
  rects: SplitViewportRects,
  headerHeight = SPLIT_PANE_HEADER_HEIGHT,
): ViewportRect {
  const minX = Math.min(rects.primary.x, rects.secondary.x);
  const minY = Math.min(rects.primary.y, rects.secondary.y);
  const maxX = Math.max(rects.primary.x + rects.primary.width, rects.secondary.x + rects.secondary.width);
  const maxY = Math.max(rects.primary.y + rects.primary.height, rects.secondary.y + rects.secondary.height);
  const headerOffset = Math.min(headerHeight, Math.max(0, minY));
  return {
    x: minX,
    y: minY - headerOffset,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY + headerOffset),
  };
}

/** 按容器矩形与视口预设计算页面模拟矩形及缩放比例。 */
export function computeLayoutForContainer(container: ViewportRect, preset: ViewportPresetId): SimulatedPageLayout {
  return computeSimulatedPageBounds(container, preset);
}

/** 解析来自 DevTools 分割手柄子视图的 IPC 输入载荷。 */
export function parseSplitterInput(raw: unknown): DevToolsSplitterInput | undefined {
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
