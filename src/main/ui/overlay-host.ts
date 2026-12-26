import electron, { type BrowserWindow, type WebContentsView } from 'electron';
import path from 'node:path';
import type { WindowLayerManager } from './layer-manager.ts';
import type { OverlayRequest } from '../../shared/types.ts';

function requireElectron(): typeof import('electron') {
  const raw: unknown = electron;
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('electron runtime unavailable in current environment');
  }
  return raw as typeof import('electron');
}

export interface OverlayHostOptions {
  window: BrowserWindow;
  layers: WindowLayerManager;
  preloadPath: string;
  loadUrl: (surface: 'overlay') => { devUrl?: string; filePath?: string };
  onBeforeOpen?: () => void;
  onResolved?: () => void;
  onClosed?: () => void;
  /** 可选视图工厂（供无头单测注入伪 WebContentsView，生产默认创建真实 Electron 视图）。 */
  viewFactory?: () => WebContentsView;
}

/**
 * 常驻预热的顶层透明模态宿主。
 *
 * 承载需要全窗半透明遮罩接管点击的场景（新建/编辑环境、分组、重命名、确认删除、⌘K 命令栏）。
 * 它处于 `WindowLayerManager` 最高层 `'overlay'` 槽位：弹出零延迟，且**底层网页永不隐藏或节流**。
 */
export class OverlayHost {
  #window: BrowserWindow;
  #layers: WindowLayerManager;
  #preloadPath: string;
  #loadUrl: OverlayHostOptions['loadUrl'];
  #view?: WebContentsView;
  #ready?: Promise<void>;
  #readySettled = false;
  #open = false;
  #opening = false;
  #openingRequest: OverlayRequest | null = null;
  #openingResolve: ((value: unknown) => void) | null = null;
  #seq = 0;
  #lastUsedAt = Date.now();
  #currentRequest: OverlayRequest | null = null;
  #pendingResolve?: (value: unknown) => void;
  #waitQueue: Array<{ request: OverlayRequest; resolve: (value: unknown) => void }> = [];
  #activeApprovalNonce?: string;
  #viewListenersAttached = new WeakSet<object>();
  #onBeforeOpen?: () => void;
  #onResolved?: () => void;
  #onClosed?: () => void;
  #viewFactory?: () => WebContentsView;

  constructor(options: OverlayHostOptions) {
    this.#window = options.window;
    this.#layers = options.layers;
    this.#preloadPath = options.preloadPath;
    this.#loadUrl = options.loadUrl;
    this.#onBeforeOpen = options.onBeforeOpen;
    this.#onResolved = options.onResolved;
    this.#onClosed = options.onClosed;
    this.#viewFactory = options.viewFactory;
  }

  /** 预热透明模态层；主窗口首绘完成后再调用，避免冷启动瞬间争抢渲染资源。 */
  warmup(): void {
    this.#lastUsedAt = Date.now();
    this.#ensureView();
  }

  /** 回收空闲隐藏态的 Overlay 渲染视图，下次打开时按需重建。 */
  reclaimIdle(idleMs = 0): number {
    if (this.#open || this.#opening || !this.#view) return 0;
    if (idleMs > 0 && Date.now() - this.#lastUsedAt < idleMs) return 0;
    this.#layers.setSlot('overlay', undefined);
    if (!this.#view.webContents.isDestroyed()) this.#view.webContents.close();
    this.#view = undefined;
    this.#ready = undefined;
    this.#readySettled = false;
    return 1;
  }

  processInfos(): Array<{ pid: number; label: string }> {
    const wc = this.webContents;
    if (!wc) return [];
    const pid = wc.getOSProcessId();
    return Number.isInteger(pid) && pid > 0 ? [{ pid, label: 'Overlay 模态层' }] : [];
  }

  #ensureView(): WebContentsView {
    if (this.#view && !this.#view.webContents.isDestroyed()) return this.#view;
    const view =
      this.#viewFactory?.() ??
      new (requireElectron().WebContentsView)({
        webPreferences: {
          preload: this.#preloadPath,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
    view.setBackgroundColor('#00000000');
    const source = this.#loadUrl('overlay');
    const loaded = source.devUrl
      ? view.webContents.loadURL(source.devUrl)
      : view.webContents.loadFile(source.filePath ?? path.resolve('index.html'), {
          search: 'surface=overlay',
        });
    this.#view = view;
    this.#readySettled = false;
    this.#attachViewLifecycleListeners(view);
    this.#ready = loaded
      .catch((err) => {
        console.warn('[overlay-host] load surface failed:', err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (this.#view === view) {
          this.#readySettled = true;
        }
      });
    this.#layers.setSlot('overlay', view, {
      visible: false,
      bounds: this.#fullBounds(),
    });
    return view;
  }

  #attachViewLifecycleListeners(view: WebContentsView): void {
    const wc = view.webContents as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => void) => void;
    };
    if (typeof wc.on !== 'function' || this.#viewListenersAttached.has(wc)) return;
    this.#viewListenersAttached.add(wc);
    const recover = () => {
      if (this.#view !== view) return;
      this.#view = undefined;
      this.#ready = undefined;
      this.#readySettled = false;
      if (this.#open || this.#opening) {
        this.#abortActiveAndRecover();
      }
    };
    wc.on('destroyed', recover);
    wc.on('render-process-gone', recover);
  }

  #drainWaitQueueNull(): void {
    const queued = this.#waitQueue.splice(0, this.#waitQueue.length);
    for (const item of queued) {
      item.resolve(null);
    }
  }

  #abortActiveAndRecover(): void {
    const wasOpen = this.#open;
    const openDone = this.#openingResolve;
    const activeDone = this.#pendingResolve;
    this.#seq += 1;
    this.#opening = false;
    this.#openingRequest = null;
    this.#openingResolve = null;
    this.#open = false;
    this.#currentRequest = null;
    this.#pendingResolve = undefined;
    this.#activeApprovalNonce = undefined;
    this.#lastUsedAt = Date.now();
    openDone?.(null);
    activeDone?.(null);
    if (this.#window.isDestroyed()) {
      this.#drainWaitQueueNull();
      this.#hideAndNotify(wasOpen, Boolean(openDone || activeDone));
      return;
    }
    if (!this.#pumpNextFromQueue()) {
      this.#hideAndNotify(wasOpen, Boolean(openDone || activeDone));
    }
  }

  #hideAndNotify(wasOpen: boolean, hadDone: boolean): void {
    this.#layers.setVisible('overlay', false);
    if (this.#view && !this.#view.webContents.isDestroyed()) {
      this.#view.webContents.send('overlay:state', null);
    }
    if (wasOpen || hadDone) {
      if (!this.#window.isDestroyed() && this.#window.webContents && !this.#window.webContents.isDestroyed()) {
        this.#window.webContents.send('overlay:closed');
      }
      this.#onResolved?.();
      this.#onClosed?.();
    }
  }

  #pumpNextFromQueue(): boolean {
    if (this.#window.isDestroyed()) {
      this.#drainWaitQueueNull();
      return false;
    }
    if (this.#waitQueue.length === 0) return false;
    const next = this.#waitQueue.shift()!;
    if (this.#view && !this.#view.webContents.isDestroyed() && this.#readySettled) {
      this.#presentRequest(next.request, next.resolve, this.#view);
      return true;
    }
    void this.#startOpen(next.request, next.resolve);
    return true;
  }

  get webContents() {
    return this.#view && !this.#view.webContents.isDestroyed() ? this.#view.webContents : undefined;
  }

  get isOpen(): boolean {
    return this.#open;
  }

  currentState(): OverlayRequest | null {
    return this.#open ? this.#currentRequest : null;
  }

  syncBounds(): void {
    if (!this.#open || !this.#view) return;
    this.#layers.setBounds('overlay', this.#fullBounds());
  }

  async open<T = unknown>(request: OverlayRequest): Promise<T | null> {
    this.#lastUsedAt = Date.now();
    if (this.#window.isDestroyed()) return null;
    // 仅快捷键唤起的 command-bar 可抢占非 pluginApproval（含 #opening 异步窗口期），其余一律走非抢占 FIFO 队列。
    const canPreempt =
      request.kind === 'command-bar' &&
      this.#currentRequest?.kind !== 'pluginApproval' &&
      this.#openingRequest?.kind !== 'pluginApproval';
    if ((this.#open || this.#opening) && !canPreempt) {
      return new Promise<T | null>((resolve) => {
        this.#waitQueue.push({
          request,
          resolve: (val) => resolve((val as T | undefined) ?? null),
        });
      });
    }
    if (this.#opening && canPreempt) {
      const preemptedOpening = this.#openingResolve;
      this.#opening = false;
      this.#openingRequest = null;
      this.#openingResolve = null;
      this.#seq += 1;
      preemptedOpening?.(null);
    }
    return new Promise<T | null>((resolve) => {
      void this.#startOpen(request, (val) => resolve((val as T | undefined) ?? null));
    });
  }

  async #startOpen(request: OverlayRequest, resolve: (value: unknown) => void): Promise<void> {
    const seq = ++this.#seq;
    const wasOpen = this.#open;
    // 仅在首次打开（尚未接管焦点）时采集原焦点归属，避免二次覆盖打开时误记成 overlay 自身。
    if (!this.#open) {
      this.#onBeforeOpen?.();
    }
    // 预热就绪快路径：免除异步 await 跳帧，同帧直接呈现透明模态层
    if (this.#view && !this.#view.webContents.isDestroyed() && this.#readySettled) {
      if (this.#pendingResolve) {
        const preempted = this.#pendingResolve;
        this.#pendingResolve = undefined;
        preempted(null);
      }
      this.#presentRequest(request, resolve, this.#view);
      return;
    }
    this.#opening = true;
    this.#openingRequest = request;
    this.#openingResolve = resolve;
    let view: WebContentsView;
    try {
      view = this.#ensureView();
      await this.#ready;
    } catch (err) {
      if (seq !== this.#seq) return;
      console.warn('[overlay-host] open surface failed:', err instanceof Error ? err.message : String(err));
      this.#opening = false;
      this.#openingRequest = null;
      this.#openingResolve = null;
      resolve(null);
      if (this.#window.isDestroyed()) {
        this.#drainWaitQueueNull();
        this.#hideAndNotify(wasOpen, true);
      } else if (!this.#open && !this.#pumpNextFromQueue()) {
        this.#hideAndNotify(wasOpen, true);
      }
      return;
    }
    if (seq !== this.#seq) return;
    this.#opening = false;
    this.#openingRequest = null;
    this.#openingResolve = null;
    if (this.#window.isDestroyed()) {
      resolve(null);
      this.#drainWaitQueueNull();
      this.#hideAndNotify(wasOpen, true);
      return;
    }
    if (view.webContents.isDestroyed()) {
      resolve(null);
      if (!this.#open && !this.#pumpNextFromQueue()) {
        this.#hideAndNotify(wasOpen, true);
      }
      return;
    }
    if (this.#pendingResolve) {
      const preempted = this.#pendingResolve;
      this.#pendingResolve = undefined;
      preempted(null);
    }
    this.#presentRequest(request, resolve, view);
  }

  #presentRequest(request: OverlayRequest, resolve: (value: unknown) => void, existingView?: WebContentsView): void {
    const view = existingView ?? this.#ensureView();
    if (this.#window.isDestroyed() || view.webContents.isDestroyed()) {
      resolve(null);
      return;
    }
    this.#activeApprovalNonce = request.kind === 'pluginApproval' ? request.approvalNonce : undefined;
    this.#open = true;
    this.#currentRequest = request;
    this.#pendingResolve = resolve;
    this.#layers.setBounds('overlay', this.#fullBounds());
    this.#layers.setVisible('overlay', true);
    this.#layers.restack();
    view.webContents.send('overlay:state', request);
    if (!view.webContents.isDestroyed()) view.webContents.invalidate();
    if (!this.#window.isDestroyed() && this.#window.isFocused()) {
      view.webContents.focus();
    }
  }

  /**
   * 通用 resolve 入口：遇到挂起的 `pluginApproval` 一律判为拒绝并告警，
   * 阻止主窗同 Realm 代码调通用 `overlay:resolve` 自批安全审批卡（H1）。
   */
  resolve(result: unknown): void {
    if (this.#currentRequest?.kind === 'pluginApproval') {
      console.warn('[overlay-host] 拦截经通用 overlay:resolve 解决 pluginApproval 的请求，按拒绝处理');
      this.#finishResolve(false);
      return;
    }
    this.#finishResolve(result ?? null);
  }

  /** 专属审批确认通道（仅限 OverlayHost webContents + 匹配一次性 approvalNonce）。 */
  resolveApproval(nonce: string, approved: boolean): boolean {
    if (
      !this.#open ||
      this.#currentRequest?.kind !== 'pluginApproval' ||
      !this.#activeApprovalNonce ||
      nonce !== this.#activeApprovalNonce
    ) {
      return false;
    }
    this.#finishResolve(approved === true);
    return true;
  }

  /** 连接断开或超时时撤回匹配 nonce 的挂起审批卡（H2）。 */
  cancelApproval(nonce: string): boolean {
    if (
      this.#open &&
      this.#currentRequest?.kind === 'pluginApproval' &&
      this.#activeApprovalNonce &&
      nonce === this.#activeApprovalNonce
    ) {
      this.#finishResolve(null);
      return true;
    }
    if (
      this.#opening &&
      this.#openingRequest?.kind === 'pluginApproval' &&
      this.#openingRequest.approvalNonce === nonce
    ) {
      const done = this.#openingResolve;
      this.#seq += 1;
      this.#opening = false;
      this.#openingRequest = null;
      this.#openingResolve = null;
      done?.(null);
      if (!this.#open && !this.#pumpNextFromQueue()) {
        this.#hideAndNotify(false, Boolean(done));
      }
      return true;
    }
    const queuedIdx = this.#waitQueue.findIndex(
      (item) => item.request.kind === 'pluginApproval' && item.request.approvalNonce === nonce,
    );
    if (queuedIdx >= 0) {
      const [removed] = this.#waitQueue.splice(queuedIdx, 1);
      removed?.resolve(null);
      return true;
    }
    return false;
  }

  #finishResolve(result: unknown): void {
    this.#seq += 1;
    const openDone = this.#openingResolve;
    this.#opening = false;
    this.#openingRequest = null;
    this.#openingResolve = null;
    const wasOpen = this.#open;
    const done = this.#pendingResolve;
    this.#pendingResolve = undefined;
    this.#activeApprovalNonce = undefined;
    this.#open = false;
    this.#lastUsedAt = Date.now();
    this.#currentRequest = null;
    openDone?.(null);
    done?.(result ?? null);
    if (this.#window.isDestroyed()) {
      this.#drainWaitQueueNull();
      this.#hideAndNotify(wasOpen, Boolean(done || openDone));
      return;
    }
    if (this.#pumpNextFromQueue()) {
      return;
    }
    this.#hideAndNotify(wasOpen, Boolean(done || openDone));
  }

  destroy(): void {
    this.#seq += 1;
    this.#opening = false;
    this.#openingRequest = null;
    const openDone = this.#openingResolve;
    this.#openingResolve = null;
    this.#open = false;
    const activeDone = this.#pendingResolve;
    this.#pendingResolve = undefined;
    this.#activeApprovalNonce = undefined;
    this.#currentRequest = null;
    openDone?.(null);
    activeDone?.(null);
    this.#drainWaitQueueNull();
    this.#layers.setSlot('overlay', undefined);
    if (this.#view && !this.#view.webContents.isDestroyed()) this.#view.webContents.close();
    this.#view = undefined;
    this.#ready = undefined;
    this.#readySettled = false;
  }

  #fullBounds() {
    const [width, height] = this.#window.getContentSize();
    return { x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) };
  }
}
