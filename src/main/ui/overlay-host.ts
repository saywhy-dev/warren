import { WebContentsView, type BrowserWindow } from 'electron';
import path from 'node:path';
import type { WindowLayerManager } from './layer-manager.ts';
import type { OverlayRequest } from '../../shared/types.ts';

export interface OverlayHostOptions {
  window: BrowserWindow;
  layers: WindowLayerManager;
  preloadPath: string;
  loadUrl: (surface: 'overlay') => { devUrl?: string; filePath?: string };
  onBeforeOpen?: () => void;
  onResolved?: () => void;
  onClosed?: () => void;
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
  #open = false;
  #seq = 0;
  #lastUsedAt = Date.now();
  #currentRequest: OverlayRequest | null = null;
  #pendingResolve?: (value: unknown) => void;
  #activeApprovalNonce?: string;
  #onBeforeOpen?: () => void;
  #onResolved?: () => void;
  #onClosed?: () => void;

  constructor(options: OverlayHostOptions) {
    this.#window = options.window;
    this.#layers = options.layers;
    this.#preloadPath = options.preloadPath;
    this.#loadUrl = options.loadUrl;
    this.#onBeforeOpen = options.onBeforeOpen;
    this.#onResolved = options.onResolved;
    this.#onClosed = options.onClosed;
  }

  /** 预热透明模态层；主窗口首绘完成后再调用，避免冷启动瞬间争抢渲染资源。 */
  warmup(): void {
    this.#lastUsedAt = Date.now();
    this.#ensureView();
  }

  /** 回收空闲隐藏态的 Overlay 渲染视图，下次打开时按需重建。 */
  reclaimIdle(idleMs = 0): number {
    if (this.#open || !this.#view) return 0;
    if (idleMs > 0 && Date.now() - this.#lastUsedAt < idleMs) return 0;
    this.#layers.setSlot('overlay', undefined);
    if (!this.#view.webContents.isDestroyed()) this.#view.webContents.close();
    this.#view = undefined;
    this.#ready = undefined;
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
    const view = new WebContentsView({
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
    this.#ready = loaded.catch((err) => {
      console.warn('[overlay-host] load surface failed:', err instanceof Error ? err.message : String(err));
    });
    this.#layers.setSlot('overlay', view, {
      visible: false,
      bounds: this.#fullBounds(),
    });
    return view;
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
    const seq = ++this.#seq;
    this.#lastUsedAt = Date.now();
    if (this.#window.isDestroyed()) return null;
    // 仅在首次打开（尚未接管焦点）时采集原焦点归属，避免二次覆盖打开时误记成 overlay 自身。
    if (!this.#open) {
      this.#onBeforeOpen?.();
    }
    const view = this.#ensureView();
    await this.#ready;
    if (seq !== this.#seq || this.#window.isDestroyed() || view.webContents.isDestroyed()) {
      return null;
    }
    if (this.#pendingResolve) {
      this.#pendingResolve(null);
      this.#pendingResolve = undefined;
    }
    this.#activeApprovalNonce = request.kind === 'pluginApproval' ? request.approvalNonce : undefined;
    this.#open = true;
    this.#currentRequest = request;
    this.#layers.setBounds('overlay', this.#fullBounds());
    this.#layers.setVisible('overlay', true);
    this.#layers.restack();
    view.webContents.send('overlay:state', request);
    if (!view.webContents.isDestroyed()) view.webContents.invalidate();
    if (!this.#window.isDestroyed() && this.#window.isFocused()) {
      view.webContents.focus();
    }
    return new Promise<T | null>((resolve) => {
      this.#pendingResolve = (val) => resolve((val as T | undefined) ?? null);
    });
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
      !this.#open ||
      this.#currentRequest?.kind !== 'pluginApproval' ||
      !this.#activeApprovalNonce ||
      nonce !== this.#activeApprovalNonce
    ) {
      return false;
    }
    this.#finishResolve(null);
    return true;
  }

  #finishResolve(result: unknown): void {
    this.#seq += 1;
    const wasOpen = this.#open;
    const done = this.#pendingResolve;
    this.#pendingResolve = undefined;
    this.#activeApprovalNonce = undefined;
    this.#open = false;
    this.#lastUsedAt = Date.now();
    this.#currentRequest = null;
    this.#layers.setVisible('overlay', false);
    if (this.#view && !this.#view.webContents.isDestroyed()) {
      this.#view.webContents.send('overlay:state', null);
    }
    done?.(result ?? null);
    if (wasOpen || done) {
      this.#onResolved?.();
      this.#onClosed?.();
    }
  }

  destroy(): void {
    this.#seq += 1;
    this.#open = false;
    if (this.#pendingResolve) {
      this.#pendingResolve(null);
      this.#pendingResolve = undefined;
    }
    this.#currentRequest = null;
    this.#layers.setSlot('overlay', undefined);
    if (this.#view && !this.#view.webContents.isDestroyed()) this.#view.webContents.close();
    this.#view = undefined;
    this.#ready = undefined;
  }

  #fullBounds() {
    const [width, height] = this.#window.getContentSize();
    return { x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) };
  }
}
