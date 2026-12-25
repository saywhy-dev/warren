/**
 * `Tab` 的 `webContents` 导航、标题、图标、弹窗分流与生命周期事件接线（零运行时 electron 依赖）。
 */
import type { BrowserWindow } from 'electron';
import { browserShortcut } from './browser-shortcuts.ts';
import { isCrossOriginSubframeUrl, type CreateWindowOptions, type Tab, type TabOptions } from './tab-entity.ts';
import type { TabState } from '../shared/types.ts';
import { validateNavigationUrl } from '../shared/validation.ts';

export interface TabNavigationWiringDeps {
  window: BrowserWindow;
  indexOf: (tabId: string) => number;
  updateState: (tabId: string, patch: Partial<TabState>) => void;
  notify: () => void;
  bumpDocumentVersion: (tabId: string, tab: Tab) => number;
  markEditUnknown: (tabId: string) => void;
  loadFavicon: (tabId: string, url: string) => Promise<void>;
  createPopupTab: (options: Partial<TabOptions> & { activate?: boolean }) => Tab;
  isCurrentTab: (tabId: string, tab: Tab) => boolean;
  onDestroyed: (tabId: string) => void;
  onEvent: (type: string, message: string) => void;
  onPopup?: (tabId: string, url: string) => void;
  onUrlVisited?: (url: string) => void;
  onOriginZoomNeeded?: (tab: Tab, url: string) => void;
  onContextMenu?: (tab: Tab, params: Electron.ContextMenuParams) => void;
  onTargetUrl?: (url: string) => void;
  onFoundInPage?: (result: Electron.Result) => void;
  onBeforeInput?: (event: Electron.Event, input: Electron.Input) => boolean;
}

/**
 * 新窗口分流。只有三档会真的进来 —— `default`（`_self`/`_parent`）由 Electron
 * 自己原地导航，具名窗口由 Electron 自己复用，都不会调到 handler（见计划文档 §7.2）。
 */
function handleTabWindowOpen(
  details: Electron.HandlerDetails,
  deps: Pick<TabNavigationWiringDeps, 'createPopupTab' | 'indexOf' | 'onEvent' | 'onPopup'>,
): Electron.WindowOpenHandlerResponse {
  switch (details.disposition) {
    case 'foreground-tab':
    case 'background-tab':
    case 'new-window': {
      const activate = details.disposition !== 'background-tab';
      return {
        action: 'allow',
        outlivesOpener: true,
        createWindow: (rawOptions) => {
          const opts = rawOptions as CreateWindowOptions;
          const tab = deps.createPopupTab({
            webContents: opts.webContents,
            webPreferences: opts.webPreferences,
            url: details.url,
            activate,
            openedBy: 'popup',
          });
          const collapsed = details.disposition === 'new-window' ? '（弹窗收敛成标签）' : '';
          deps.onEvent(
            'tab.opened',
            `${details.disposition} → 标签 ${deps.indexOf(tab.id) + 1}${collapsed} ${details.url}`,
          );
          deps.onPopup?.(tab.id, details.url);
          const wc = tab.webContents;
          if (!wc) throw new Error('新标签没有可用的 webContents');
          return wc;
        },
      };
    }
    default:
      // 实测到不了这里。纯防御：绝不让页面开出不受 Environment 管控的窗口。
      deps.onEvent('popup.denied', `${details.disposition} ${details.url}`);
      return { action: 'deny' };
  }
}

/** 为指定标签绑定全部 `webContents` 导航、媒体、图标、弹窗与销毁事件。 */
export function wireTabWebContents(tab: Tab, deps: TabNavigationWiringDeps): void {
  const wc = tab.webContents;
  if (!wc) return;
  const id = tab.id;

  wc.setWindowOpenHandler((details) => handleTabWindowOpen(details, deps));

  // 页面获得焦点时键盘事件只发给它自己的 webContents，不会经过 app shell。
  wc.on('before-input-event', (event, input) => {
    if (deps.onBeforeInput?.(event, input)) {
      return;
    }
    const shortcut = browserShortcut(input);
    if (!shortcut) return;
    event.preventDefault();
    deps.window.webContents.send('browser:shortcut', shortcut);
  });

  const sync = (patch: Partial<TabState> = {}) => {
    deps.updateState(id, { ...tab.state, ...patch });
    deps.notify();
  };

  wc.on('page-title-updated', () => sync());
  wc.on('will-navigate', (event, url) => {
    try {
      validateNavigationUrl(url);
    } catch (error) {
      event.preventDefault();
      const message = error instanceof Error ? error.message : '不允许导航到不安全的协议';
      deps.onEvent('browser.navBlocked', `已拦截不安全导航：${message}`);
    }
  });
  wc.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      tab.setLoadError(undefined);
      sync({ loading: true });
    }
  });
  wc.on('did-navigate', (_event, url) => {
    const documentVersion = deps.bumpDocumentVersion(id, tab);
    tab.resetEditDirtiness();
    deps.onEvent('browser.navigated', `标签 ${deps.indexOf(id) + 1} → ${url}`);
    deps.onUrlVisited?.(url);
    deps.onOriginZoomNeeded?.(tab, url);
    // 换了页面，上一个页面的图标就不是这个标签的了（和 Chrome 一致）
    sync({ url, favicon: undefined, documentVersion, editDirtiness: 'clean' });
  });
  wc.on('context-menu', (_event, params) => {
    deps.onContextMenu?.(tab, params);
  });
  wc.on('update-target-url', (_event, url) => {
    deps.onTargetUrl?.(url);
  });
  wc.on('found-in-page', (_event, result) => {
    deps.onFoundInPage?.(result);
  });
  wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame === false) return;
    const documentVersion = deps.bumpDocumentVersion(id, tab);
    deps.onUrlVisited?.(url);
    sync({ url, documentVersion });
  });
  // 跨源子帧挂载或导航时主框架同源探针无法覆盖其编辑状态，保守标记 unknown（若已 edited 则保持 edited）
  wc.on('did-frame-navigate', (_event, url, _httpResponseCode, _httpStatusText, isMainFrame) => {
    if (isMainFrame) return;
    const mainUrl = wc.isDestroyed() ? '' : wc.getURL();
    if (isCrossOriginSubframeUrl(mainUrl, url)) {
      deps.markEditUnknown(id);
    }
  });
  wc.on('page-favicon-updated', (_event, favicons) => {
    const url = favicons[0];
    if (url) void deps.loadFavicon(id, url);
  });
  // 重新开始加载就清掉上一次的错误——不然「换了个好地址」之后界面还挂着旧报错
  wc.on('did-start-loading', () => {
    tab.setLoadError(undefined);
    sync({ loading: true });
  });
  wc.on('did-stop-loading', () => sync({ loading: false }));
  // 只有主框架失败才算这个标签是坏的；iframe / 子资源失败不该把整个页面标红
  wc.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (!isMainFrame) return;
    tab.setLoadError(`${errorDescription || 'ERR_FAILED'} (${errorCode})`);
    sync();
  });
  wc.on('media-started-playing', () => sync({ audible: true }));
  wc.on('media-paused', () => sync({ audible: false }));

  // 页面自己调 window.close() 会走到这里：Electron 已经把 webContents 销毁了；
  // 若该标签已因 sleep() 从 #tabs 摘除，则保留休眠占位标签，不误删。
  wc.on('destroyed', () => {
    if (deps.isCurrentTab(id, tab)) deps.onDestroyed(id);
  });
}
