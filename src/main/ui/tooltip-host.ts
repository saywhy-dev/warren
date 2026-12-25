import electron, { type BrowserWindow, type WebContents } from 'electron';
import path from 'node:path';
import type {
  OverlayTooltipRequest,
  TargetUrlPreviewState,
  TooltipLayerState,
  ViewportRect,
} from '../../shared/types.ts';

function requireElectron(): typeof import('electron') {
  const raw: unknown = electron;
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('electron runtime unavailable in current environment');
  }
  return raw as typeof import('electron');
}

export interface TooltipHostOptions {
  mainWindow: BrowserWindow;
  preloadPath: string;
  loadUrl: (surface: 'tooltip') => { devUrl?: string; filePath?: string };
  windowCtor?: new (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow;
}

/**
 * 原生 tooltip 与链接预览层（一个透明、不可聚焦、不吃鼠标事件的子窗口）。
 *
 * 为什么不是 DOM 也不是 `WebContentsView`：
 * - 主窗 DOM 永远在原生网页视图下方，tooltip 与左下角链接预览胶囊一进网页区域就会被遮挡；
 * - `WebContentsView` 没有 `setIgnoreMouseEvents`，整窗盖住会把页面点击全吃掉。
 *
 * 内部维护双独立槽（`#tooltip` 与 `#targetUrl`）：
 * - 子窗可见性由 `Boolean(#tooltip || #targetUrl)` 决定；
 * - `hide()` 仅清空 `#tooltip`，不影响链接预览；`setTargetUrl()` 独立维护左下角链接预览胶囊。
 */
export class TooltipHost {
  #mainWindow: BrowserWindow;
  #preloadPath: string;
  #loadUrl: TooltipHostOptions['loadUrl'];
  #windowCtor?: TooltipHostOptions['windowCtor'];
  #win?: BrowserWindow;
  #ready?: Promise<void>;
  #visible = false;
  #seq = 0;
  #targetUrlSeq = 0;
  #tooltip: OverlayTooltipRequest | null = null;
  #targetUrl: TargetUrlPreviewState | null = null;
  #lastUsedAt = Date.now();
  #onMainChanged = () => {
    this.hideAll();
  };

  constructor(options: TooltipHostOptions) {
    this.#mainWindow = options.mainWindow;
    this.#preloadPath = options.preloadPath;
    this.#loadUrl = options.loadUrl;
    this.#windowCtor = options.windowCtor;
    // 锚点与视口均为当前主窗坐标：窗口一动/失焦/隐藏就撤掉，避免浮层钉在旧位置。
    this.#mainWindow.on('move', this.#onMainChanged);
    this.#mainWindow.on('resize', this.#onMainChanged);
    this.#mainWindow.on('blur', this.#onMainChanged);
    this.#mainWindow.on('hide', this.#onMainChanged);
  }

  /** 回收空闲隐藏态的 tooltip 窗口，下次悬停时按需重建（保留主窗监听不丢失）。 */
  reclaimIdle(idleMs = 0): number {
    if (this.#visible || !this.#win) return 0;
    if (idleMs > 0 && Date.now() - this.#lastUsedAt < idleMs) return 0;
    this.#destroyChildWindow();
    return 1;
  }

  currentState(): TooltipLayerState | null {
    if (!this.#visible || (!this.#tooltip && !this.#targetUrl)) return null;
    return { tooltip: this.#tooltip, targetUrl: this.#targetUrl };
  }

  processInfos(): Array<{ pid: number; label: string }> {
    const wc = this.webContents;
    if (!wc) return [];
    const pid = wc.getOSProcessId();
    return Number.isInteger(pid) && pid > 0 ? [{ pid, label: 'Tooltip 原生层' }] : [];
  }

  get webContents(): WebContents | undefined {
    return this.#win && !this.#win.isDestroyed() && !this.#win.webContents.isDestroyed()
      ? this.#win.webContents
      : undefined;
  }

  async show(request: OverlayTooltipRequest): Promise<void> {
    const seq = ++this.#seq;
    if (this.#mainWindow.isDestroyed()) return;
    const win = this.#ensureWindow();
    await this.#ready;
    if (seq !== this.#seq || this.#mainWindow.isDestroyed() || win.isDestroyed()) return;
    this.#tooltip = request;
    this.#syncSurface(win);
  }

  hide(): void {
    this.#seq += 1;
    if (!this.#tooltip && !this.#visible) return;
    if (!this.#tooltip) return;
    this.#tooltip = null;
    this.#syncSurface();
  }

  /** 同时清空 tooltip 与链接预览两槽并立即隐藏顶层子窗（开浮层 / 窗口移动失焦时调用）。 */
  hideAll(): void {
    this.#seq += 1;
    this.#targetUrlSeq += 1;
    if (!this.#tooltip && !this.#targetUrl && !this.#visible) return;
    this.#tooltip = null;
    this.#targetUrl = null;
    this.#syncSurface();
  }

  /** 独立更新左下角链接悬停预览胶囊；空串或无效视口立即清空该槽位而不干扰 tooltip 槽。 */
  async setTargetUrl(url: string, viewport?: ViewportRect | null): Promise<void> {
    const targetSeq = ++this.#targetUrlSeq;
    const trimmed = url.trim();
    if (!trimmed || !viewport || viewport.width <= 0 || viewport.height <= 0) {
      if (!this.#targetUrl) return;
      this.#targetUrl = null;
      this.#syncSurface();
      return;
    }
    if (this.#mainWindow.isDestroyed()) return;
    const win = this.#ensureWindow();
    await this.#ready;
    if (targetSeq !== this.#targetUrlSeq || this.#mainWindow.isDestroyed() || win.isDestroyed()) return;
    this.#targetUrl = { url: trimmed, viewport: { ...viewport } };
    this.#syncSurface(win);
  }

  destroy(): void {
    if (!this.#mainWindow.isDestroyed()) {
      this.#mainWindow.off('move', this.#onMainChanged);
      this.#mainWindow.off('resize', this.#onMainChanged);
      this.#mainWindow.off('blur', this.#onMainChanged);
      this.#mainWindow.off('hide', this.#onMainChanged);
    }
    this.#destroyChildWindow();
  }

  #destroyChildWindow(): void {
    this.#seq += 1;
    this.#targetUrlSeq += 1;
    this.#tooltip = null;
    this.#targetUrl = null;
    if (this.#win && !this.#win.isDestroyed()) this.#win.destroy();
    this.#win = undefined;
    this.#ready = undefined;
    this.#visible = false;
  }

  #syncSurface(targetWin?: BrowserWindow): void {
    const hasAny = Boolean(this.#tooltip || this.#targetUrl);
    this.#lastUsedAt = Date.now();
    const win = targetWin ?? this.#win;
    if (!hasAny) {
      this.#visible = false;
      const wc = this.webContents;
      if (wc) wc.send('tooltip:state', null);
      if (win && !win.isDestroyed()) win.hide();
      return;
    }
    if (!win || win.isDestroyed() || this.#mainWindow.isDestroyed()) return;
    const content = this.#mainWindow.getContentBounds();
    win.setBounds({
      x: Math.round(content.x),
      y: Math.round(content.y),
      width: Math.max(1, content.width),
      height: Math.max(1, content.height),
    });
    const state: TooltipLayerState = {
      tooltip: this.#tooltip,
      targetUrl: this.#targetUrl,
    };
    if (!win.webContents.isDestroyed()) {
      win.webContents.send('tooltip:state', state);
    }
    this.#visible = true;
    win.showInactive();
  }

  #ensureWindow(): BrowserWindow {
    if (this.#win && !this.#win.isDestroyed()) return this.#win;
    const WinCtor = this.#windowCtor ?? requireElectron().BrowserWindow;
    const win = new WinCtor({
      parent: this.#mainWindow,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      roundedCorners: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: this.#preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    // 只画不接：点击/悬停全部落到下面主窗的网页视图与 chrome。
    win.setIgnoreMouseEvents(true);
    const source = this.#loadUrl('tooltip');
    this.#ready = (
      source.devUrl
        ? win.webContents.loadURL(source.devUrl)
        : win.webContents.loadFile(source.filePath ?? path.resolve('index.html'), { search: 'surface=tooltip' })
    ).catch((err) => {
      console.warn('[tooltip-host] load surface failed:', err instanceof Error ? err.message : String(err));
    });
    this.#win = win;
    return win;
  }
}
