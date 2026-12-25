/**
 * `TabManager` 的原生视窗槽位（`'page'` / `'pageSecondary'` / `'below'`）与隐藏宿主窗挂载控制器（零运行时 electron 依赖）。
 */
import type { WebContentsView } from 'electron';
import type { BackgroundHostLike } from './ui/background-host.ts';
import type { WindowLayerManager } from './ui/layer-manager.ts';
import type { ViewportRect } from '../shared/types.ts';

export interface TabViewMountOptions {
  layers: WindowLayerManager;
  backgroundHost?: BackgroundHostLike;
  getViewport?: () => ViewportRect;
  isViewportReady?: () => boolean;
  onMountChanged: () => void;
  onViewChanged: () => void;
  onTouchActive: (tabId: string) => void;
}

export class TabViewMount {
  #options: TabViewMountOptions;
  #viewport: ViewportRect = { x: 0, y: 0, width: 800, height: 600 };
  #attached: WebContentsView | undefined;
  /** 当前 `#attached` 所占用的主窗口原生槽位（单面为 `'page'`，双面同屏 Agent 槽为 `'pageSecondary'`）。 */
  #attachedSlot: 'page' | 'pageSecondary' = 'page';
  /** `attachBelow()` 挂上去的那个视图（临时「让后台环境收得到输入」用）。 */
  #below: WebContentsView | undefined;
  /** 这个环境的页面是否正在右侧区域显示。**没显示就绝不往窗口里塞视图**。 */
  #visible = false;
  /**
   * 原生视图要不要真的画出来。和 `#visible` 分开：`#visible` 是「这个环境的页面
   * 归不归这个窗口」，这个是「这一刻让不让它露脸」——渲染层有浮层压到页面区域时
   * 要临时让开，因为原生视图永远在 DOM 之上。
   */
  #viewVisible = true;

  constructor(options: TabViewMountOptions) {
    this.#options = options;
    if (options.getViewport) {
      this.#viewport = options.getViewport();
    }
  }

  get showing(): boolean {
    return this.#attached !== undefined;
  }

  get attachedSlot(): 'page' | 'pageSecondary' {
    return this.#attachedSlot;
  }

  get attachedBelow(): boolean {
    return this.#below !== undefined;
  }

  get visible(): boolean {
    return this.#visible;
  }

  get viewVisible(): boolean {
    return this.#viewVisible;
  }

  isViewAttached(view: WebContentsView): boolean {
    return this.#attached === view;
  }

  isViewBelow(view: WebContentsView): boolean {
    return this.#below === view;
  }

  /**
   * 把当前标签的视图附到窗口**最底层**：不抢显示，但让 Chromium 认为它是 visible 的。
   * 附上去会**抢走 webContents 焦点**，调用方必须马上把焦点还给正在显示的那个。
   */
  attachBelow(view: WebContentsView): boolean {
    if (this.#below === view) return false;
    const bounds = this.#effectiveViewport();
    this.#viewport = bounds;
    if (this.#options.backgroundHost) {
      // 当前视图正挂在主窗口页面槽：仅在被浮层/插件页让开（viewVisible=false）时临时借挂到隐藏宿主窗
      if (this.#attached === view) {
        if (this.#viewVisible) return false;
        if (this.#options.layers.slotView(this.#attachedSlot) === view) {
          this.#options.layers.setSlot(this.#attachedSlot, undefined);
        }
        this.#attached = undefined;
      }
      this.#options.backgroundHost.attach(view, bounds);
      this.#below = view;
      this.#options.onMountChanged();
      return true;
    }
    if (this.#attached === view) return false; // 已经挂着了（就是被显示的那个）
    this.#options.layers.setSlot('below', view, { visible: true, bounds });
    this.#below = view;
    this.#options.onMountChanged();
    return true;
  }

  /** 摘掉 `attachBelow` 挂上去的那个视图；若属于当前显示中的 Space 且被浮层让开时借走的，用完归还主窗口 `'page'` 槽。 */
  detachBelow(activeView: WebContentsView | undefined, options?: { restorePage?: boolean }): void {
    if (!this.#below) return;
    const detached = this.#below;
    this.#below = undefined;
    if (this.#options.backgroundHost) {
      this.#options.backgroundHost.detach(detached);
      if (this.#visible && !this.#attached && options?.restorePage !== false && activeView === detached) {
        const bounds = this.#effectiveViewport();
        this.#viewport = bounds;
        const visible = this.#viewVisible && this.#viewportReady();
        this.#attached = detached;
        this.#options.layers.setSlot(this.#attachedSlot, detached, { visible, bounds });
      }
    } else if (this.#options.layers.slotView('below') === detached) {
      this.#options.layers.setSlot('below', undefined);
    }
    this.#options.onMountChanged();
  }

  setViewport(bounds: ViewportRect, activeView: WebContentsView | undefined): void {
    this.#viewport = bounds;
    const visible = this.#viewVisible && this.#viewportReady();
    if (activeView && this.#attached === activeView) {
      this.#options.layers.setBounds(this.#attachedSlot, bounds);
      this.#options.layers.setVisible(this.#attachedSlot, visible);
    }
    if (this.#below) {
      if (this.#options.backgroundHost) {
        this.#options.backgroundHost.setSize(this.#below, bounds);
      } else {
        this.#options.layers.setBounds('below', bounds);
      }
    }
  }

  /**
   * 让开 / 收回页面视图。不改变 attach 状态——只是画不画的问题，
   * 所以浮层关掉后页面还在原位，不会重新加载。
   */
  setViewVisible(visible: boolean, activeView: WebContentsView | undefined): void {
    this.#viewVisible = visible;
    if (visible && this.#visible && !this.#attached && this.#below) {
      // 用户关闭浮层/插件页时立刻收回正在隐藏宿主窗借挂的前台视图，避免页面短暂空白
      this.detachBelow(activeView, { restorePage: true });
      return;
    }
    if (!this.#attached) return;
    const effective = visible && this.#viewportReady();
    if (this.#options.layers.slotView(this.#attachedSlot) === this.#attached) {
      this.#options.layers.setVisible(this.#attachedSlot, effective);
    }
  }

  /** 把当前标签的视图放进指定原生槽位（默认 `'page'`，双面同屏 Agent 槽为 `'pageSecondary'`）。 */
  attach(slot: 'page' | 'pageSecondary', getActive: () => { id: string; view: WebContentsView } | undefined): void {
    // 从 attachBelow 的临时宿主升级成显示中的视图时，先清掉底层引用，
    // 否则之后 detachBelow 会把刚提到顶层的同一个视图再摘掉。
    this.detachBelow(undefined, { restorePage: false });
    if (this.#attached && this.#attachedSlot !== slot) {
      if (this.#options.layers.slotView(this.#attachedSlot) === this.#attached) {
        this.#options.layers.setSlot(this.#attachedSlot, undefined);
      }
      this.#attached = undefined;
    }
    this.#attachedSlot = slot;
    this.#visible = true;
    this.showActive(getActive);
    this.#options.onMountChanged();
  }

  detach(): void {
    this.#visible = false;
    // 切走之后「被界面让开」这个状态就没意义了：下次再挂上来应当从不让开开始
    // （不复位的话，后台环境会因为一个陈旧的 false 被 assertInputOnScreen 拒绝）
    this.#viewVisible = true;
    this.detachBelow(undefined, { restorePage: false });
    if (this.#attached) {
      if (this.#options.layers.slotView(this.#attachedSlot) === this.#attached) {
        this.#options.layers.setSlot(this.#attachedSlot, undefined);
      }
      this.#attached = undefined;
    }
    this.#attachedSlot = 'page';
    this.#options.onMountChanged();
  }

  /** 在移除或休眠指定标签视图时清理对应挂载槽位引用。 */
  releaseView(view: WebContentsView, wasActive: boolean): void {
    if (wasActive && this.#attached === view) {
      if (this.#options.layers.slotView(this.#attachedSlot) === view) {
        this.#options.layers.setSlot(this.#attachedSlot, undefined);
      }
      this.#attached = undefined;
    }
    if (this.#below === view) this.detachBelow(undefined, { restorePage: false });
  }

  showActive(getActive: () => { id: string; view: WebContentsView } | undefined): void {
    // 没显示在右侧区域就不要往窗口里加视图。
    // 否则后台环境的页面自己开标签时，新视图会盖到当前显示的页面上面。
    if (!this.#visible) return;
    const tab = getActive();
    if (!tab) return;
    // 防止同一 WebContentsView 同时挂在隐藏宿主窗与主窗口
    if (this.#below === tab.view) this.detachBelow(undefined, { restorePage: false });
    const bounds = this.#effectiveViewport();
    this.#viewport = bounds;
    const visible = this.#viewVisible && this.#viewportReady();
    this.#attached = tab.view;
    this.#options.onTouchActive(tab.id);
    this.#options.layers.setSlot(this.#attachedSlot, tab.view, { visible, bounds });
    this.#options.onMountChanged();
    this.#options.onViewChanged();
  }

  #effectiveViewport(): ViewportRect {
    return this.#options.getViewport?.() ?? this.#viewport;
  }

  #viewportReady(): boolean {
    return this.#options.isViewportReady ? this.#options.isViewportReady() : true;
  }
}
