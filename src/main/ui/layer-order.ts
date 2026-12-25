import type { SpaceId, SpaceLayoutMode, SplitViewportRects, ViewportRect } from '../../shared/types.ts';

/**
 * 窗口子视图的固定 7 层 Z-Order 栈（从底到顶）。
 *
 * 任何视图切换与挂载都必须经由这一张表重排，禁止业务模块直接调 `addChildView`
 * 去猜当前排在谁上面（历史事故：切 Tab 后新页把 InputShield 盖掉、attachBelow 残影）。
 */
export const LAYER_SLOTS = ['below', 'page', 'pageSecondary', 'devtools', 'shield', 'splitter', 'overlay'] as const;

export type LayerSlot = (typeof LAYER_SLOTS)[number];

export interface SlotRecord<T> {
  view?: T;
  visible: boolean;
  bounds?: ViewportRect;
}

/**
 * 纯逻辑视图层顺序模型（不依赖 Electron，可用于单测断言不变式）。
 */
export class LayerOrderModel<T> {
  #slots: Record<LayerSlot, SlotRecord<T>> = {
    below: { visible: true },
    page: { visible: true },
    pageSecondary: { visible: false },
    devtools: { visible: false },
    shield: { visible: false },
    splitter: { visible: false },
    overlay: { visible: false },
  };

  setSlot(slot: LayerSlot, view: T | undefined, bounds?: ViewportRect, visible?: boolean): void {
    const prev = this.#slots[slot];
    const defaultVisible =
      prev.view === undefined && view !== undefined
        ? slot === 'below' || slot === 'page' || slot === 'pageSecondary'
        : prev.visible;
    this.#slots[slot] = {
      view,
      visible: view !== undefined ? (visible ?? defaultVisible) : false,
      bounds: bounds ?? prev.bounds,
    };
  }

  setBounds(slot: LayerSlot, bounds: ViewportRect): void {
    this.#slots[slot].bounds = bounds;
  }

  setVisible(slot: LayerSlot, visible: boolean): void {
    this.#slots[slot].visible = visible;
  }

  get(slot: LayerSlot): Readonly<SlotRecord<T>> {
    return this.#slots[slot];
  }

  /**
   * 计算从底到顶应当挂载进父 View 的有序视图序列。
   * 未设置的槽位不占位；同一个 view 引用去重（以更高层为准）。
   */
  orderedViews(): T[] {
    const result: T[] = [];
    const seen = new Set<T>();
    for (let i = LAYER_SLOTS.length - 1; i >= 0; i -= 1) {
      const view = this.#slots[LAYER_SLOTS[i]].view;
      if (view === undefined || seen.has(view)) continue;
      seen.add(view);
      result.unshift(view);
    }
    return result;
  }

  /** 判断实际子视图列表是否与期望槽序完全一致（含去重后顺序）。 */
  isInOrder(actualChildren: readonly T[]): boolean {
    const expected = this.orderedViews();
    const relevant = actualChildren.filter((child) => expected.includes(child));
    if (relevant.length !== expected.length) return false;
    return expected.every((view, index) => relevant[index] === view);
  }

  snapshot(): Record<LayerSlot, { attached: boolean; visible: boolean; bounds?: ViewportRect }> {
    return {
      below: {
        attached: this.#slots.below.view !== undefined,
        visible: this.#slots.below.visible && this.#slots.below.view !== undefined,
        bounds: this.#slots.below.bounds,
      },
      page: {
        attached: this.#slots.page.view !== undefined,
        visible: this.#slots.page.visible && this.#slots.page.view !== undefined,
        bounds: this.#slots.page.bounds,
      },
      pageSecondary: {
        attached: this.#slots.pageSecondary.view !== undefined,
        visible: this.#slots.pageSecondary.visible && this.#slots.pageSecondary.view !== undefined,
        bounds: this.#slots.pageSecondary.bounds,
      },
      devtools: {
        attached: this.#slots.devtools.view !== undefined,
        visible: this.#slots.devtools.visible && this.#slots.devtools.view !== undefined,
        bounds: this.#slots.devtools.bounds,
      },
      shield: {
        attached: this.#slots.shield.view !== undefined,
        visible: this.#slots.shield.visible && this.#slots.shield.view !== undefined,
        bounds: this.#slots.shield.bounds,
      },
      splitter: {
        attached: this.#slots.splitter.view !== undefined,
        visible: this.#slots.splitter.visible && this.#slots.splitter.view !== undefined,
        bounds: this.#slots.splitter.bounds,
      },
      overlay: {
        attached: this.#slots.overlay.view !== undefined,
        visible: this.#slots.overlay.visible && this.#slots.overlay.view !== undefined,
        bounds: this.#slots.overlay.bounds,
      },
    };
  }
}

/**
 * 双槽纯调度策略（供主进程 `EnvViewCoordinator` 复用与 `node --test` 独立单测）。
 */
export function resolveSpaceContainer(input: {
  splitActive: boolean;
  space: SpaceId;
  singleContainer: ViewportRect;
  splitRects?: SplitViewportRects;
}): ViewportRect {
  if (input.splitActive && input.splitRects) {
    return input.space === 'agent' ? input.splitRects.secondary : input.splitRects.primary;
  }
  return input.singleContainer;
}

export function resolveShieldBounds(input: {
  splitActive: boolean;
  singleBounds: ViewportRect;
  splitRects?: SplitViewportRects;
}): ViewportRect {
  if (input.splitActive && input.splitRects) {
    return input.splitRects.secondary;
  }
  return input.singleBounds;
}

export function shouldClearPageSecondaryOnStop(input: { stoppedEnvId: string; selectedEnvId?: string }): boolean {
  return Boolean(input.selectedEnvId && input.stoppedEnvId === input.selectedEnvId);
}

export function canEnterSpaceSplit(input: {
  selectedEnvId?: string;
  hasSpaces: boolean;
  devToolsDocked: boolean;
}): boolean {
  return Boolean(input.selectedEnvId && input.hasSpaces && !input.devToolsDocked);
}

export function shouldAttachSecondaryOnTabCreate(input: {
  envId: string;
  selectedEnvId?: string;
  layoutMode: SpaceLayoutMode;
  space: SpaceId;
}): boolean {
  return input.space === 'agent' && input.layoutMode === 'split' && input.envId === input.selectedEnvId;
}

export function shouldSwitchSpaceForDevTools(input: {
  isSplit: boolean;
  effectiveDock: 'right' | 'bottom' | 'detach';
  activeSpace: SpaceId;
  targetSpace: SpaceId;
}): boolean {
  if (input.isSplit && input.effectiveDock === 'detach') return false;
  return input.activeSpace !== input.targetSpace;
}

/** 仅在无停靠 DevTools 且目标标签无效时不拆双面：先校验目标标签再判定是否退出 split。 */
export function shouldExitSplitForDevTools(input: {
  isSplit: boolean;
  effectiveDock: 'right' | 'bottom' | 'detach';
  hasValidTarget: boolean;
}): boolean {
  return input.isSplit && input.hasValidTarget && input.effectiveDock !== 'detach';
}
