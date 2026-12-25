import electron, { type BrowserWindow, type Session, type WebContents, type WebContentsView } from 'electron';
import type { X509Certificate } from 'node:crypto';
import path from 'node:path';
import { TabList, closeAgentOnlySet, closeSet } from './domain/tabs.ts';
import { tabReclaimDecision } from './domain/reclaim-policy.ts';
import { leafSignedByCa } from './domain/trusted-ca.ts';
import { browserShortcut } from './browser-shortcuts.ts';
import { fetchCachedFavicon, loadUrlAfterNetworkSync, reloadWithNetworkSync } from './env/wake-sync.ts';
import type { BrowserController } from './browser/controller.ts';
import type { BackgroundHostLike } from './ui/background-host.ts';
import type { WindowLayerManager } from './ui/layer-manager.ts';
import type { EditDirtiness, EnvRunPhase, SpaceId, TabRef, TabState, ViewportRect } from '../shared/types.ts';
import { validateNavigationUrl } from '../shared/validation.ts';

const PAGE_PRELOAD_PATH = path.join(
  typeof __dirname === 'string' ? __dirname : import.meta.dirname,
  'page-preload.cjs',
);

/** 视图缺省安全设置。和 Environment 原来的一致，不要在这里放松。 */
const VIEW_PREFERENCES = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
  // 默认允许 Chromium 对不可见后台标签降频省内存；当前可见或 Agent 持 lease 时由 TabManager 动态关闭降频。
  backgroundThrottling: true,
  // 环境页的 preload：补 window.chrome 的 API 表面，见该文件顶部注释
  preload: PAGE_PRELOAD_PATH,
} as const;

/** 标签状态变化合并到这个窗口再通知渲染层，否则一次加载会触发十几次全量刷新。 */
const CHANGE_THROTTLE_MS = 100;

/** favicon 要转成 data URL 塞进 TabState，所以必须有上限，别让一个巨大响应卡住主进程。 */
const MAX_FAVICON_BYTES = 256 * 1024;
const MAX_FAVICON_CACHE = 128;

/** 「最近关闭」栈的深度（⌘⇧T 用）。Chrome 是 25，我们用不着那么多。 */
const CLOSED_STACK_MAX = 10;

/**
 * 新标签的落地页。
 *
 * 走我们自己的 `warren://` scheme（主进程供给一张静态页），不是 `about:blank`：
 * 空白页在标签条上只剩一行「新标签页」，而这张页能说清「你在哪个环境里」。
 */
export const NEW_TAB_URL = 'warren://newtab';

/** 新标签页带上环境 id，那张静态页才知道自己该显示哪个环境的身份。 */
export function newTabUrl(environmentId: string): string {
  return `${NEW_TAB_URL}/?env=${encodeURIComponent(environmentId)}`;
}

/**
 * `setWindowOpenHandler` 的 `createWindow` 回调实参会多带这两个字段，
 * 但 Electron 的 d.ts 只声明了 `BrowserWindowConstructorOptions`。
 * 官方文档的 BrowserView 示例也是直接解构它们，所以这里显式收窄。
 */
type CreateWindowOptions = Electron.BrowserWindowConstructorOptions & {
  webContents?: WebContents;
  webPreferences?: Electron.WebPreferences;
};

/**
 * 判断子帧 URL 与主框架 URL 是否跨源。
 * `about:blank` / `about:srcdoc` / `javascript:` 继承宿主同源；opaque origin（`'null'`）或解析失败时保守视为跨源。
 */
export function isCrossOriginSubframeUrl(mainUrl: string, frameUrl: string): boolean {
  if (!frameUrl || frameUrl === 'about:blank' || frameUrl === 'about:srcdoc' || frameUrl.startsWith('javascript:')) {
    return false;
  }
  if (!mainUrl) return true;
  try {
    const mainOrigin = new URL(mainUrl).origin;
    const frameOrigin = new URL(frameUrl).origin;
    if (frameOrigin === 'null' || mainOrigin === 'null') return true;
    return mainOrigin !== frameOrigin;
  } catch {
    return true;
  }
}

interface TabOptions {
  session: Session;
  space: SpaceId;
  shortRef?: string;
  openedBy?: 'human' | 'agent' | 'popup';
  /** 该环境额外信任的 CA 或动态解析器；用于每张 webContents 的证书兜底。 */
  trustedCa?: X509Certificate | (() => X509Certificate | undefined);
  /** `window.open` 场景下 Electron 已经建好的 guest，必须复用它 */
  webContents?: WebContents;
  webPreferences?: Electron.WebPreferences;
  url?: string;
  /** 初始主框架文档代际版本（默认 1；从休眠重建时延续单调递增）。 */
  documentVersion?: number;
  /** 初始编辑代际序号（默认 0；从休眠重建时延续单调递增）。 */
  editSeq?: number;
  /** 仅创建视图暂缓首跳导航（供唤醒期等待代理同步屏障完成）。 */
  deferLoad?: boolean;
  /** 导航前网络同步屏障（失败 fail-closed）。 */
  ensureNetworkSynced?: () => Promise<void>;
}

/**
 * 一个标签：只持有 `WebContentsView` 和它的生命周期。
 * 顺序/激活在 `TabList`，事件接线和挂载在 `TabManager`。
 */
export class Tab {
  readonly id: string;
  readonly space: SpaceId;
  readonly shortRef?: string;
  readonly openedBy?: 'human' | 'agent' | 'popup';
  readonly view: WebContentsView;
  #createdAt = new Date().toISOString();
  #error?: string;
  #documentVersion: number;
  #editDirtiness: EditDirtiness = 'clean';
  #editSeq: number;
  #ensureNetworkSynced?: () => Promise<void>;

  constructor(id: string, options: TabOptions) {
    this.id = id;
    this.space = options.space;
    this.shortRef = options.shortRef;
    this.openedBy = options.openedBy;
    this.#documentVersion = options.documentVersion ?? 1;
    this.#editSeq = options.editSeq ?? 0;
    this.#ensureNetworkSynced = options.ensureNetworkSynced;
    // 传了 guest 就必须复用；自己新建会阻塞 opener 的同步 window.open
    // （见 docs/TAB-MODULE-PLAN.md §10 坑 2/3）
    const WebContentsViewCtor = electron.WebContentsView;
    this.view = options.webContents
      ? new WebContentsViewCtor({ webContents: options.webContents })
      : new WebContentsViewCtor({
          webPreferences: {
            ...VIEW_PREFERENCES,
            ...options.webPreferences,
            session: options.session,
          },
        });
    this.#wireCertificateTrust(options.trustedCa);
  }

  /**
   * Session 的 `setCertificateVerifyProc` 仍负责正常链路；这里再给每个 tab 装一层
   * `certificate-error`。原因是 Chromium 会把证书失败按域名缓存在网络服务里：
   * 环境先直连失败、之后才 bind 代理/CA 时，同一个 Session 重启后仍可能直接命中缓存。
   * 实测新 webContents 上的 `certificate-error` 能绕过该缓存；校验仍是同一张 CA 的验签，
   * 不是无脑放行。
   */
  #wireCertificateTrust(trustedCa?: X509Certificate | (() => X509Certificate | undefined)): void {
    if (!trustedCa) return;
    const wc = this.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    const resolveCa = typeof trustedCa === 'function' ? trustedCa : () => trustedCa;
    wc.on('certificate-error', (event, _url, _error, certificate, callback) => {
      const currentCa = resolveCa();
      if (currentCa && leafSignedByCa(certificate.data, currentCa)) {
        event.preventDefault();
        callback(true);
      } else {
        callback(false);
      }
    });
  }

  /**
   * 页面自己调 `window.close()` 之后 `view.webContents` 会变成 `undefined`。
   * 所以每次访问都过这一层，不要直接摸 `view.webContents`。
   */
  get webContents(): WebContents | undefined {
    return this.view.webContents as WebContents | undefined;
  }

  /** 主框架加载失败 / 重新开始加载时由 `TabManager` 调。 */
  setLoadError(message?: string): void {
    this.#error = message;
  }

  get documentVersion(): number {
    return this.#documentVersion;
  }

  get editDirtiness(): EditDirtiness {
    return this.#editDirtiness;
  }

  get editSeq(): number {
    return this.#editSeq;
  }

  /** 标记当前文档存在未提交编辑（零载荷单向跃迁并递增编辑代际序号）。 */
  markEdited(): void {
    this.#editDirtiness = 'edited';
    this.#editSeq += 1;
  }

  /** 若当前为 clean 且无法确认无编辑（如探针异常或跨源子帧），升为 unknown 保守保护并递增编辑代际序号。 */
  markEditUnknown(): void {
    if (this.#editDirtiness === 'clean') {
      this.#editDirtiness = 'unknown';
      this.#editSeq += 1;
    }
  }

  /** 主框架完成新文档导航时重置为 clean（保持 editSeq 单调递增，避免代际撞车）。 */
  resetEditDirtiness(): void {
    this.#editDirtiness = 'clean';
  }

  /** 推进当前标签主框架文档代际版本（严格单调递增）。 */
  bumpDocumentVersion(): number {
    this.#documentVersion += 1;
    return this.#documentVersion;
  }

  get state(): TabState {
    const wc = this.webContents;
    const live = wc && !wc.isDestroyed() ? wc : undefined;
    return {
      id: this.id,
      space: this.space,
      ...(this.shortRef ? { shortRef: this.shortRef } : {}),
      ...(this.openedBy ? { openedBy: this.openedBy } : {}),
      title: live?.getTitle() ?? '',
      url: live?.getURL() ?? '',
      loading: live?.isLoading() ?? false,
      audible: live?.isCurrentlyAudible() ?? false,
      muted: live?.isAudioMuted() ?? false,
      error: this.#error,
      documentVersion: this.#documentVersion,
      editDirtiness: this.#editDirtiness,
      createdAt: this.#createdAt,
    };
  }

  setMuted(muted: boolean): void {
    const wc = this.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.setAudioMuted(muted);
  }

  /** 动态切换后台降频：当前显示或 Agent 持权时关掉，切走后台时重新打开。 */
  setBackgroundThrottling(enabled: boolean): void {
    const wc = this.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.setBackgroundThrottling(enabled);
  }

  /** 当前标签所属 Chromium 渲染进程的 OS PID（供内存归因使用）。 */
  get osProcessId(): number | undefined {
    const wc = this.webContents;
    if (!wc || wc.isDestroyed()) return undefined;
    const pid = wc.getOSProcessId();
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  }

  loadURL(url: string): void {
    const safeUrl = validateNavigationUrl(url, { allowViewSource: true });
    const wc = this.webContents;
    if (!wc || wc.isDestroyed()) return;
    // 导航失败页面自己会显示错误页，不打断流程 —— 但**必须留痕**：
    // 静默失败最难查（内置页 / 插件页加载不了时表现就是「标签一片空白」）。
    // 等待网络同步异步返回后必须复检 isDestroyed，防等待期间标签被关抛 Object has been destroyed。
    loadUrlAfterNetworkSync(safeUrl, this.#ensureNetworkSynced, () => {
      if (wc.isDestroyed()) return Promise.resolve();
      return wc.loadURL(safeUrl);
    });
  }

  destroy(): void {
    const wc = this.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.close();
  }
}

/** `list()` 的返回比 `TabState` 多一个 `active` —— UI 和 CLI 都要知道哪个是当前标签。 */
export type TabListItem = TabState & { active: boolean };

export interface TabManagerOptions {
  envId: string;
  space: SpaceId;
  window: BrowserWindow;
  /** 窗口原生层管理器 */
  layers: WindowLayerManager;
  /** 读取当前真实页面视口（单一真相源，避免新建或后台 Space 沿用 0,0,800,600 默认值） */
  getViewport?: () => ViewportRect;
  /** 渲染层是否已经上报过有效视口；未就绪前不把默认 800x600 视图画到左上角 */
  isViewportReady?: () => boolean;
  session: Session;
  trustedCa?: X509Certificate | (() => X509Certificate | undefined);
  ensureNetworkSynced?: () => Promise<void>;
  /** 状态变更通知（已节流）—— 渲染层刷新用 */
  onChanged: () => void;
  /** 挂在窗口里的视图换了（新建/切换/关闭）—— 遮罩与 DevTools 要跟随更新 */
  onViewChanged: () => void;
  /** 最后一个标签被关掉 —— 调用方负责停掉整个环境 */
  onEmpty: () => void;
  onEvent: (type: string, message: string) => void;
  createController: (tabId: string, webContents: WebContents) => BrowserController;
  /** 标签的 webContents 被销毁后调用（遥测/DevTools 等按标签挂的东西要拆掉） */
  onTabDestroyed: (tabId: string) => void;
  /** 页面开出了新标签（`window.open` 收敛处）——环境级 popup 队列据此记录 */
  onPopup?: (tabId: string, url: string) => void;
  /** 主框架发生实际导航（含页内导航），用于跨环境地址历史。 */
  onUrlVisited?: (url: string) => void;
  /** 网页主框架完成切换后恢复按域偏好（例如页面缩放比例）。 */
  onOriginZoomNeeded?: (tab: Tab, url: string) => void;
  /** 网页原生右键菜单请求。 */
  onContextMenu?: (tab: Tab, params: Electron.ContextMenuParams) => void;
  /** 鼠标悬停链接预览 URL 变化。 */
  onTargetUrl?: (url: string) => void;
  /** 页内查找命中进度回调。 */
  onFoundInPage?: (result: Electron.Result) => void;
  /** 动态插件快捷键拦截回调（PB3）；返回 true 表示已消费并阻止默认行为。 */
  onBeforeInput?: (event: Electron.Event, input: Electron.Input) => boolean;
  /** 是否允许对后台不可见且无 Agent 租约的标签启用降频（默认 true）。 */
  throttleBackgroundTabs?: boolean;
  /** 永久隐藏宿主窗：提供后 `attachBelow()` 改挂到隐藏宿主窗，彻底不碰主窗口 `'below'` 槽与用户浮层。 */
  backgroundHost?: BackgroundHostLike;
  now?: () => number;
}

/**
 * 一个 Environment 的标签集合。
 *
 * **这里是创建 `WebContentsView` 的唯一入口**：新窗口分流、事件接线、视图挂载
 * 全收在这里，Environment 只跟它打交道。
 *
 * 关键约束（实测记录见 docs/TAB-MODULE-PLAN.md §10）：
 * - `createWindow` 必须复用 Electron 给的 `opts.webContents`，否则主进程死锁
 * - `background-tab` / `new-window` 时 `opts.webContents` 可能是 undefined，要自己建并手动 loadURL
 * - 页面 `window.close()` 会真的销毁 webContents，之后 `view.webContents` 是 undefined
 */
export class TabManager {
  #options: TabManagerOptions;
  #list = new TabList();
  #tabs = new Map<string, Tab>();
  #controllers = new Map<string, BrowserController>();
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
  #changeTimer?: ReturnType<typeof setTimeout>;
  /** 每个标签最后一次被选中或使用的时间戳，供后台标签自动睡眠判断。 */
  #tabLastActive = new Map<string, number>();
  /** 每个标签的主框架文档代际版本（跨休眠/重建保持严格单调递增）。 */
  #documentVersions = new Map<string, number>();
  /** 每个标签的单调编辑代际序号（跨休眠/重建保持严格单调递增，供 confirmToken 校验）。 */
  #editSeqs = new Map<string, number>();
  /** 全局设置是否允许后台标签降频。 */
  #throttlingAllowed = true;
  /** 当前环境是否被 Agent 持有活跃租约（持权期禁止降频，保障后台脚本定时器稳定）。 */
  #leaseActive = false;
  /** favicon URL → data URL。undefined 表示取过一次、失败了。 */
  #favicons = new Map<string, string | undefined>();
  /**
   * 最近关掉的标签（⌘⇧T 用），新的在前。
   *
   * 只在**人关掉 / 页面自己 close** 时入栈；环境停掉（`destroy()`）不算——
   * 那是「环境没了」，不是「手滑关了个标签」。
   */
  #closed: Array<{ url: string; title: string }> = [];
  #nextShortSeq = 1;
  #destroyed = false;

  constructor(options: TabManagerOptions) {
    this.#options = options;
    this.#throttlingAllowed = options.throttleBackgroundTabs ?? true;
    if (options.getViewport) {
      this.#viewport = options.getViewport();
    }
  }

  get activeId(): string | undefined {
    return this.#list.activeId;
  }

  get space(): SpaceId {
    return this.#options.space;
  }

  get size(): number {
    return this.#list.size;
  }

  /** 当前标签的视图是否挂在窗口上。用来断言「窗口里同时只有一个环境的页面」。 */
  get showing(): boolean {
    return this.#attached !== undefined;
  }

  /** 当前挂在主窗口上的原生槽位。 */
  get attachedSlot(): 'page' | 'pageSecondary' {
    return this.#attachedSlot;
  }

  /** 视图挂在窗口上、但可能正为渲染层浮层让位。诊断用。 */
  get viewVisible(): boolean {
    return this.#viewVisible;
  }

  /** 当前标签的 DevTools 开着没。诊断用（不唤醒休眠标签）。 */
  get devToolsOpen(): boolean {
    const wc = this.#peekActive()?.view.webContents;
    return Boolean(wc && !wc.isDestroyed() && wc.isDevToolsOpened());
  }

  list(): TabListItem[] {
    return this.#list.list.map((tab) => ({ ...tab, active: tab.id === this.#list.activeId }));
  }

  /** 只读当前激活标签的快照状态，不触发休眠标签实例化。 */
  activeState(): TabState | undefined {
    return this.#list.activeId ? this.#list.get(this.#list.activeId) : undefined;
  }

  /** 单个标签的对外状态（兼容运行中与休眠占位标签）。 */
  item(id: string): TabListItem {
    const tab = this.#tabs.get(id);
    const state = tab ? tab.state : this.#list.get(id);
    if (!state) throw new Error(`unknown tab: ${id}`);
    return { ...state, active: id === this.#list.activeId };
  }

  /** 只读当前已实例化的激活标签，绝不触发休眠标签唤醒（供布局/诊断/查询使用）。 */
  peekActive(): Tab | undefined {
    return this.#list.activeId ? this.#tabs.get(this.#list.activeId) : undefined;
  }

  /** 只读指定 id 或 TabRef 已实例化的标签，绝不触发休眠标签唤醒。 */
  peekTab(ref: TabRef): Tab | undefined {
    const id = this.#list.resolve(ref);
    return id ? this.#tabs.get(id) : undefined;
  }

  /** 只读指定 TabRef 的状态（含休眠标签），绝不触发休眠标签唤醒。 */
  stateFor(ref: TabRef): TabListItem | undefined {
    const id = this.#list.resolve(ref);
    if (!id) return undefined;
    return this.item(id);
  }

  /** 只读指定 TabRef 已实例化的控制器，绝不触发休眠标签唤醒。 */
  peekControllerFor(ref: TabRef): BrowserController | undefined {
    const id = this.#list.resolve(ref);
    return id ? this.#controllers.get(id) : undefined;
  }

  /** 只读当前已实例化的激活控制器，绝不触发休眠标签唤醒。 */
  peekController(): BrowserController | undefined {
    return this.#list.activeId ? this.#controllers.get(this.#list.activeId) : undefined;
  }

  /** 读取当前激活标签；若它处于休眠占位态，则透明实例化并返回。 */
  active(): Tab | undefined {
    const id = this.#list.activeId;
    if (!id) return undefined;
    return this.#tabs.get(id) ?? this.ensureMaterialized(id);
  }

  /** 当前激活标签的 CDP 控制层（若标签休眠则先透明唤醒）。 */
  controller(): BrowserController | undefined {
    const id = this.#list.activeId;
    if (!id) return undefined;
    this.ensureMaterialized(id);
    return this.#controllers.get(id);
  }

  controllerFor(ref?: TabRef): BrowserController | undefined {
    if (ref === undefined) return this.controller();
    const id = this.#list.resolve(ref);
    if (!id) return undefined;
    this.ensureMaterialized(id);
    return this.#controllers.get(id);
  }

  /** 把 UI / CLI 给的引用解析成 tabId。输入类操作要靠它判断「是不是当前激活标签」。 */
  resolveRef(ref: TabRef): string | undefined {
    return this.#list.resolve(ref);
  }

  /**
   * 创建一个休眠占位标签（零 WebContentsView、零渲染进程），用于启动/唤醒环境时的惰性恢复。
   * 仅当 `activate === true && materializeIfActive !== false` 时立即实例化。
   */
  createSleeping(options: {
    url: string;
    title?: string;
    favicon?: string;
    activate?: boolean;
    materializeIfActive?: boolean;
  }): TabState {
    if (options.activate && options.materializeIfActive !== false) {
      return this.create({ url: options.url, activate: true }).state;
    }
    const id = crypto.randomUUID();
    const shortRef = `t${this.#nextShortSeq++}`;
    const openedBy: 'human' | 'agent' = this.#options.space === 'agent' ? 'agent' : 'human';
    const state: TabState = {
      id,
      space: this.#options.space,
      shortRef,
      openedBy,
      title: options.title || options.url || '休眠标签',
      url: options.url,
      ...(options.favicon ? { favicon: options.favicon } : {}),
      loading: false,
      audible: false,
      muted: false,
      sleeping: true,
      documentVersion: 1,
      editDirtiness: 'clean',
      createdAt: new Date().toISOString(),
    };
    this.#documentVersions.set(id, 1);
    this.#list.add(state, { activate: Boolean(options.activate) });
    this.#tabLastActive.set(id, this.#now());
    this.#notify();
    return state;
  }

  /** 若指定标签处于休眠占位态，立刻建出真实 WebContentsView 与 CDP 控制器并加载其 URL。 */
  ensureMaterialized(id: string): Tab | undefined {
    const existing = this.#tabs.get(id);
    if (existing) return existing;
    const state = this.#list.get(id);
    if (!state) return undefined;

    const nextVersion = (this.#documentVersions.get(id) ?? state.documentVersion ?? 1) + 1;
    this.#documentVersions.set(id, nextVersion);

    const tab = new Tab(id, {
      session: this.#options.session,
      space: this.#options.space,
      shortRef: state.shortRef,
      openedBy: state.openedBy,
      trustedCa: this.#options.trustedCa,
      url: state.url,
      documentVersion: nextVersion,
      editSeq: this.#editSeqs.get(id) ?? 0,
      ensureNetworkSynced: this.#options.ensureNetworkSynced,
    });
    this.#tabs.set(id, tab);
    this.#wire(tab);
    this.#tabLastActive.set(id, this.#now());
    this.#list.update(id, { sleeping: false, loading: Boolean(state.url), documentVersion: nextVersion });

    const wc = tab.webContents;
    if (wc) this.#controllers.set(id, this.#options.createController(id, wc));
    if (state.url) tab.loadURL(state.url);
    this.#syncThrottling();
    this.#notify();
    return tab;
  }

  /** 返回指定标签的单调活跃时间戳；缺失则返回 null（不以纪元 0 替代）。 */
  tabLastActiveMonoMs(id: string): number | null {
    const value = this.#tabLastActive.get(id);
    return value !== undefined && Number.isFinite(value) ? value : null;
  }

  /** 读取标签内存编辑脏状态（零内容采集）。 */
  editDirtinessOf(id: string): EditDirtiness {
    return this.#tabs.get(id)?.editDirtiness ?? this.#list.get(id)?.editDirtiness ?? 'clean';
  }

  /** 读取标签单调编辑代际序号（零内容采集）。 */
  editSeqOf(id: string): number {
    return this.#tabs.get(id)?.editSeq ?? this.#editSeqs.get(id) ?? 0;
  }

  /** 标记指定标签存在未提交编辑并递增单调 editSeq。 */
  markEdited(tabId: string): boolean {
    const tab = this.#tabs.get(tabId);
    if (!tab) return false;
    const changed = tab.editDirtiness !== 'edited';
    tab.markEdited();
    this.#editSeqs.set(tabId, tab.editSeq);
    if (changed) {
      this.#list.update(tabId, { editDirtiness: 'edited' });
      this.#notify();
    }
    return true;
  }

  /** 将指定标签编辑状态保守标记为 unknown（仅从 clean 升级）。 */
  markEditUnknown(tabId: string): boolean {
    const tab = this.#tabs.get(tabId);
    if (!tab) return false;
    const changed = tab.editDirtiness === 'clean';
    tab.markEditUnknown();
    this.#editSeqs.set(tabId, tab.editSeq);
    if (changed) {
      this.#list.update(tabId, { editDirtiness: tab.editDirtiness });
      this.#notify();
    }
    return true;
  }

  /** 按 WebContents id 反查受管标签并标记编辑脏状态（零载荷 IPC 入口）。 */
  markEditedByWebContentsId(wcId: number): boolean {
    for (const tab of this.#tabs.values()) {
      const wc = tab.webContents;
      if (wc && !wc.isDestroyed() && wc.id === wcId) {
        return this.markEdited(tab.id);
      }
    }
    return false;
  }

  /**
   * 休眠指定标签：销毁其 WebContentsView 与渲染进程，在标签条保留 URL / 标题 / 图标。
   * 正在加载、发声、含未保存/未知编辑或打开 DevTools 的标签受保护不可休眠；
   * 正在屏幕显示的激活标签也绝不休眠（仅当 Space 完全隐藏且显式传入 `allowActive: true` 时可休眠其激活标签）。
   */
  sleep(ref: TabRef, options: { allowActive?: boolean } = {}): boolean {
    const id = this.#list.resolve(ref);
    if (!id) return false;
    const isActive = id === this.#list.activeId;
    if (isActive && (!options.allowActive || this.#visible || this.#attached !== undefined)) {
      return false;
    }
    const tab = this.#tabs.get(id);
    if (!tab) return false;
    const state = tab.state;
    const editDirtiness = tab.editDirtiness ?? this.#list.get(id)?.editDirtiness ?? 'clean';
    if (state.audible || state.loading || editDirtiness === 'edited' || editDirtiness === 'unknown') return false;
    const wc = tab.webContents;
    if (wc && !wc.isDestroyed() && wc.isDevToolsOpened()) return false;

    const previousFavicon = this.#list.get(id)?.favicon;
    this.#list.update(id, {
      title: state.title || state.url || '休眠标签',
      url: state.url,
      ...(previousFavicon ? { favicon: previousFavicon } : {}),
      loading: false,
      audible: false,
      muted: state.muted,
      error: undefined,
      sleeping: true,
      editDirtiness: 'clean',
    });

    // 先从 #tabs 摘除再 destroy：防止 wc.on('destroyed') 误把休眠占位标签整条删掉
    this.#tabs.delete(id);
    this.#controllers.get(id)?.detach();
    this.#controllers.delete(id);
    this.#options.onTabDestroyed(id);
    if (this.#below === tab.view) this.detachBelow({ restorePage: false });
    tab.destroy();
    this.#notify();
    return true;
  }

  /** 休眠超过指定闲置时长的后台标签（统一经 `tabReclaimDecision` 判定并在销毁前复核）。 */
  sleepIdle(
    idleMs: number,
    now = this.#now(),
    options: {
      includeActiveIfHidden?: boolean;
      envPhase?: EnvRunPhase;
      isEnvSelected?: boolean;
      isEnvPinned?: boolean;
      hasActiveLease?: boolean;
      hasManagedSession?: boolean;
      inFlightCommands?: number;
      hasActiveNetSession?: boolean;
    } = {},
  ): number {
    if (idleMs <= 0) return 0;
    const allowActive = Boolean(options.includeActiveIfHidden) && !this.#visible && this.#attached === undefined;
    let slept = 0;
    for (const id of [...this.#tabs.keys()]) {
      const tab = this.#tabs.get(id);
      if (!tab) continue;
      const isActive = id === this.#list.activeId;
      if (isActive && !allowActive) continue;
      const state = tab.state;
      const decision = tabReclaimDecision(
        {
          envId: this.#options.envId,
          tabId: id,
          envPhase: options.envPhase ?? 'ready',
          isEnvSelected: options.isEnvSelected ?? false,
          isEnvPinned: options.isEnvPinned ?? false,
          isActiveTab: isActive && !allowActive,
          isVisibleInUi: isActive && (this.#visible || this.#attached !== undefined),
          hasActiveLease: options.hasActiveLease ?? this.#leaseActive,
          hasManagedSession: options.hasManagedSession ?? false,
          inFlightCommands: options.inFlightCommands ?? 0,
          isAudible: state.audible,
          isLoading: state.loading,
          hasActiveNetSession: options.hasActiveNetSession ?? false,
          editDirtiness: tab.editDirtiness,
          lastActiveMonoMs: this.tabLastActiveMonoMs(id),
          idleThresholdMs: idleMs,
        },
        now,
      );
      if (decision.allowed && this.sleep(id, { allowActive })) {
        slept += 1;
      }
    }
    return slept;
  }

  /** 立即休眠当前 Space 内全部可安全释放的非激活标签（统一经 `tabReclaimDecision` 判定）。 */
  sleepAllInactive(
    options: {
      includeActiveIfHidden?: boolean;
      envPhase?: EnvRunPhase;
      isEnvSelected?: boolean;
      isEnvPinned?: boolean;
      hasActiveLease?: boolean;
      hasManagedSession?: boolean;
      inFlightCommands?: number;
      hasActiveNetSession?: boolean;
    } = {},
  ): number {
    const allowActive = Boolean(options.includeActiveIfHidden) && !this.#visible && this.#attached === undefined;
    const now = this.#now();
    let slept = 0;
    for (const id of [...this.#tabs.keys()]) {
      const tab = this.#tabs.get(id);
      if (!tab) continue;
      const isActive = id === this.#list.activeId;
      if (isActive && !allowActive) continue;
      const state = tab.state;
      const decision = tabReclaimDecision(
        {
          envId: this.#options.envId,
          tabId: id,
          envPhase: options.envPhase ?? 'ready',
          isEnvSelected: options.isEnvSelected ?? false,
          isEnvPinned: options.isEnvPinned ?? false,
          isActiveTab: isActive && !allowActive,
          isVisibleInUi: isActive && (this.#visible || this.#attached !== undefined),
          hasActiveLease: options.hasActiveLease ?? this.#leaseActive,
          hasManagedSession: options.hasManagedSession ?? false,
          inFlightCommands: options.inFlightCommands ?? 0,
          isAudible: state.audible,
          isLoading: state.loading,
          hasActiveNetSession: options.hasActiveNetSession ?? false,
          editDirtiness: tab.editDirtiness,
          lastActiveMonoMs: this.tabLastActiveMonoMs(id),
          idleThresholdMs: 0,
        },
        now,
      );
      if (decision.allowed && this.sleep(id, { allowActive })) slept += 1;
    }
    return slept;
  }

  /** 同步全局「后台标签降频」开关。 */
  setThrottleBackgroundTabs(enabled: boolean): void {
    this.#throttlingAllowed = enabled;
    this.#syncThrottling();
  }

  /** 同步 Agent Lease 活跃状态（持权期间关闭降频，交还后恢复后台降频）。 */
  setLeaseActive(active: boolean): void {
    if (this.#leaseActive === active) return;
    this.#leaseActive = active;
    this.#syncThrottling();
  }

  /** 返回当前 Space 全部标签的进程归因信息（不触发休眠标签唤醒）。 */
  tabProcessMetrics(): Array<{
    id: string;
    space: SpaceId;
    title: string;
    url: string;
    active: boolean;
    sleeping: boolean;
    audible: boolean;
    pid?: number;
  }> {
    return this.#list.list.map((entry) => {
      const live = this.#tabs.get(entry.id);
      const sleeping = Boolean(entry.sleeping) || !live;
      return {
        id: entry.id,
        space: entry.space,
        title: live ? live.state.title || entry.title : entry.title,
        url: live ? live.state.url || entry.url : entry.url,
        active: entry.id === this.#list.activeId,
        sleeping,
        audible: live ? live.state.audible : false,
        pid: sleeping ? undefined : live?.osProcessId,
      };
    });
  }

  /**
   * 新建标签。`window.open` 分流和 UI / CLI 的新建都走这里。
   * **必须同步返回**：`setWindowOpenHandler` 的 `createWindow` 要同步拿到 webContents。
   */
  create(options: Partial<TabOptions> & { activate?: boolean } = {}): Tab {
    const id = crypto.randomUUID();
    const shortRef = options.shortRef ?? `t${this.#nextShortSeq++}`;
    const openedBy = options.openedBy ?? (this.#options.space === 'agent' ? 'agent' : 'human');
    const tab = new Tab(id, {
      session: this.#options.session,
      space: this.#options.space,
      shortRef,
      openedBy,
      trustedCa: this.#options.trustedCa,
      webContents: options.webContents,
      webPreferences: options.webPreferences,
      url: options.url,
      documentVersion: 1,
      ensureNetworkSynced: this.#options.ensureNetworkSynced,
    });

    this.#tabs.set(id, tab);
    this.#documentVersions.set(id, 1);
    this.#tabLastActive.set(id, this.#now());
    this.#wire(tab);
    this.#list.add({ ...tab.state, sleeping: false }, { activate: options.activate ?? true });

    const wc = tab.webContents;
    if (wc) this.#controllers.set(id, this.#options.createController(id, wc));

    // guest 是 Electron 建的、它自己会导航（也才带得上 POST body）；我们自己建的必须手动加载
    if (!options.webContents && options.url && !options.deferLoad) tab.loadURL(options.url);

    if (this.#list.activeId === id) this.#showActive();
    this.#syncThrottling();
    this.#notify();
    return tab;
  }

  select(ref: TabRef): Tab | undefined {
    const id = this.#list.resolve(ref);
    if (!id || !this.#list.select(id)) return undefined;
    const tab = this.ensureMaterialized(id);
    this.#tabLastActive.set(id, this.#now());
    this.#showActive();
    this.#syncThrottling();
    this.#notify();
    return tab;
  }

  /**
   * 刷新指定标签，绝不切换当前激活标签。
   * 若传入 `expectedDocumentVersion` 且与当前文档代际不符，抛 `TARGET_CHANGED`；标签不存在抛 `TAB_NOT_FOUND`。
   */
  reload(ref: TabRef, options: { hard?: boolean; expectedDocumentVersion?: number } = {}): TabListItem {
    const id = this.#list.resolve(ref);
    if (!id || (!this.#tabs.has(id) && !this.#list.get(id))) {
      throw Object.assign(new Error(`TAB_NOT_FOUND: tab not found: ${String(ref)}`), { code: 'TAB_NOT_FOUND' });
    }
    const currentVersion = this.#documentVersionOf(id);
    if (options.expectedDocumentVersion !== undefined && currentVersion !== options.expectedDocumentVersion) {
      throw Object.assign(new Error('TARGET_CHANGED: 页面已切换或刷新'), { code: 'TARGET_CHANGED' });
    }
    const existing = this.#tabs.get(id);
    if (!existing) {
      // 休眠标签直接原位重建加载（不改 activeId），重建过程已单调递增 documentVersion
      const woken = this.ensureMaterialized(id);
      if (!woken) {
        throw Object.assign(new Error(`TAB_NOT_FOUND: tab not found: ${String(ref)}`), { code: 'TAB_NOT_FOUND' });
      }
      return this.item(id);
    }
    const wc = existing.webContents;
    if (!wc || wc.isDestroyed()) {
      throw Object.assign(new Error(`TAB_NOT_FOUND: tab not found: ${String(ref)}`), { code: 'TAB_NOT_FOUND' });
    }
    existing.setLoadError(undefined);
    reloadWithNetworkSync({
      url: existing.state.url,
      ensureNetworkSynced: this.#options.ensureNetworkSynced,
      isDestroyed: () => wc.isDestroyed(),
      hard: options.hard,
      reload: () => wc.reload(),
      reloadIgnoringCache: () => wc.reloadIgnoringCache(),
      onSyncFailed: () => {
        if (this.#destroyed || this.#tabs.get(id) !== existing) return;
        this.#list.update(id, { ...existing.state, loading: false });
        this.#notify();
      },
    });
    this.#list.update(id, { ...existing.state, loading: true, error: undefined });
    this.#notify();
    return this.item(id);
  }

  /** 关标签（兼容运行中与休眠占位标签）。 */
  close(ref: TabRef): boolean {
    const id = this.#list.resolve(ref);
    if (!id || (!this.#tabs.has(id) && !this.#list.get(id))) return false;
    this.#remove(id, true);
    return true;
  }

  /** 仅关闭由 Agent 或页面弹窗打开的临时标签，保留人工标签（或至少保留 1 个标签避免停环境）。 */
  closeAgentOpened(): number {
    const targets = closeAgentOnlySet(this.#list.list, this.#list.activeId);
    for (const target of targets) this.#remove(target, true);
    return targets.length;
  }

  /** 拖拽排序：只改顺序，**不重新挂视图**（重挂会让页面闪一下）。 */
  reorder(from: number, to: number): boolean {
    if (!this.#list.reorder(from, to)) return false;
    this.#notify();
    return true;
  }

  /** 右键菜单的「关闭其他 / 关闭右侧」，返回真的关掉了几个。 */
  closeMany(ref: TabRef, mode: 'others' | 'right'): number {
    const id = this.#list.resolve(ref);
    if (!id) return 0;
    const targets = closeSet(this.#list.list, id, mode);
    for (const target of targets) this.#remove(target, true);
    return targets.length;
  }

  /** 静音开关。返回更新后的标签；标签不在时 undefined，由调用方报 TAB_NOT_FOUND。 */
  setMuted(ref: TabRef, muted: boolean): TabListItem | undefined {
    const id = this.#list.resolve(ref);
    if (!id) return undefined;
    const tab = this.#tabs.get(id);
    if (!tab) return undefined;
    tab.setMuted(muted);
    this.#list.update(id, { muted });
    this.#notify();
    return this.item(id);
  }

  /**
   * ⌘⇧T：重新打开最近关掉的那个标签。
   *
   * **不还原到原来的位置**，直接追加到末尾——`TabList` 只支持尾部追加，
   * 而「位置」在这件事上不重要（Chrome 也是插回原位，但我们不做拖拽排序，差异看不出来）。
   * 空 URL（about:blank）不入栈，所以这里一定有个地址可开。
   */
  reopen(): Tab | undefined {
    const entry = this.#closed.shift();
    if (!entry) return undefined;
    const tab = this.create({ url: entry.url, activate: true });
    this.#options.onEvent('tab.reopened', `重新打开 ${entry.title || entry.url}`);
    return tab;
  }

  /** 最近关闭栈（诊断 / 测试用）。 */
  get recentlyClosed(): ReadonlyArray<{ url: string; title: string }> {
    return this.#closed;
  }

  /**
   * 把当前标签的视图附到窗口**最底层**：不抢显示，但让 Chromium 认为它是 visible 的。
   *
   * 为什么需要它：视图没附到窗口上时（后台环境），页面自报 `visibility: hidden`，
   * Chromium 会把输入事件**直接丢掉**（CDP 的和原生的都丢）——实测三次全失败。
   * 附到最底层之后页面自报 visible，**CDP 输入能落进去**，而人看到的仍是上面那个视图。
   *
   * 附上去会**抢走 webContents 焦点**（实测），所以调用方必须马上把焦点还给正在显示的那个
   * （见 `EnvironmentManager.ensureOperable`）——不然人打字会打进一个看不见的页面。
   */
  attachBelow(): boolean {
    const tab = this.active();
    if (!tab) return false;
    const view = tab.view;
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
      this.#syncThrottling();
      return true;
    }
    if (this.#attached === view) return false; // 已经挂着了（就是被显示的那个）
    this.#options.layers.setSlot('below', view, { visible: true, bounds });
    this.#below = view;
    this.#syncThrottling();
    return true;
  }

  /** 摘掉 `attachBelow` 挂上去的那个视图；若属于当前显示中的 Space 且被浮层让开时借走的，用完归还主窗口 `'page'` 槽。 */
  detachBelow(options?: { restorePage?: boolean }): void {
    if (!this.#below) return;
    const detached = this.#below;
    this.#below = undefined;
    if (this.#options.backgroundHost) {
      this.#options.backgroundHost.detach(detached);
      if (this.#visible && !this.#attached && options?.restorePage !== false) {
        const activeTab = this.#peekActive();
        if (activeTab && activeTab.view === detached) {
          const bounds = this.#effectiveViewport();
          this.#viewport = bounds;
          const visible = this.#viewVisible && this.#viewportReady();
          this.#attached = detached;
          this.#options.layers.setSlot(this.#attachedSlot, detached, { visible, bounds });
        }
      }
    } else if (this.#options.layers.slotView('below') === detached) {
      this.#options.layers.setSlot('below', undefined);
    }
    this.#syncThrottling();
  }

  get attachedBelow(): boolean {
    return this.#below !== undefined;
  }

  setViewport(bounds: ViewportRect): void {
    this.#viewport = bounds;
    const tab = this.#peekActive();
    const visible = this.#viewVisible && this.#viewportReady();
    if (tab && this.#attached === tab.view) {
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
  setViewVisible(visible: boolean): void {
    this.#viewVisible = visible;
    if (visible && this.#visible && !this.#attached && this.#below) {
      // 用户关闭浮层/插件页时立刻收回正在隐藏宿主窗借挂的前台视图，避免页面短暂空白
      this.detachBelow({ restorePage: true });
      return;
    }
    if (!this.#attached) return;
    const effective = visible && this.#viewportReady();
    if (this.#options.layers.slotView(this.#attachedSlot) === this.#attached) {
      this.#options.layers.setVisible(this.#attachedSlot, effective);
    }
  }

  /** 把当前标签的视图放进指定原生槽位（默认 `'page'`，双面同屏 Agent 槽为 `'pageSecondary'`）。 */
  attach(slot: 'page' | 'pageSecondary' = 'page'): void {
    // 从 attachBelow 的临时宿主升级成显示中的视图时，先清掉底层引用，
    // 否则之后 detachBelow 会把刚提到顶层的同一个视图再摘掉。
    this.detachBelow({ restorePage: false });
    if (this.#attached && this.#attachedSlot !== slot) {
      if (this.#options.layers.slotView(this.#attachedSlot) === this.#attached) {
        this.#options.layers.setSlot(this.#attachedSlot, undefined);
      }
      this.#attached = undefined;
    }
    this.#attachedSlot = slot;
    this.#visible = true;
    this.#showActive();
    this.#syncThrottling();
  }

  detach(): void {
    this.#visible = false;
    // 切走之后「被界面让开」这个状态就没意义了：下次再挂上来应当从不让开开始
    // （不复位的话，后台环境会因为一个陈旧的 false 被 assertInputOnScreen 拒绝）
    this.#viewVisible = true;
    this.detachBelow({ restorePage: false });
    if (this.#attached) {
      if (this.#options.layers.slotView(this.#attachedSlot) === this.#attached) {
        this.#options.layers.setSlot(this.#attachedSlot, undefined);
      }
      this.#attached = undefined;
    }
    this.#attachedSlot = 'page';
    this.#syncThrottling();
  }

  destroy(): void {
    this.#destroyed = true;
    if (this.#changeTimer) {
      clearTimeout(this.#changeTimer);
      this.#changeTimer = undefined;
    }
    for (const item of [...this.#list.list]) this.#remove(item.id, true, { silent: true });
    this.#tabLastActive.clear();
    this.#documentVersions.clear();
    this.#editSeqs.clear();
    this.#favicons.clear();
  }

  // ── 内部 ──────────────────────────────────────────────────────────

  #documentVersionOf(id: string): number {
    return (
      this.#documentVersions.get(id) ?? this.#tabs.get(id)?.documentVersion ?? this.#list.get(id)?.documentVersion ?? 1
    );
  }

  #bumpDocumentVersion(id: string, tab?: Tab): number {
    const next = Math.max(this.#documentVersionOf(id), tab?.documentVersion ?? 0) + 1;
    this.#documentVersions.set(id, next);
    if (tab) {
      while (tab.documentVersion < next) tab.bumpDocumentVersion();
    }
    return next;
  }

  #wire(tab: Tab): void {
    const wc = tab.webContents;
    if (!wc) return;
    const id = tab.id;

    wc.setWindowOpenHandler((details) => this.#onWindowOpen(details));

    // 页面获得焦点时键盘事件只发给它自己的 webContents，不会经过 app shell。
    wc.on('before-input-event', (event, input) => {
      if (this.#options.onBeforeInput?.(event, input)) {
        return;
      }
      const shortcut = browserShortcut(input);
      if (!shortcut) return;
      event.preventDefault();
      this.#options.window.webContents.send('browser:shortcut', shortcut);
    });

    const sync = (patch: Partial<TabState> = {}) => {
      this.#list.update(id, { ...tab.state, ...patch });
      this.#notify();
    };

    wc.on('page-title-updated', () => sync());
    wc.on('will-navigate', (event, url) => {
      try {
        validateNavigationUrl(url);
      } catch (error) {
        event.preventDefault();
        const message = error instanceof Error ? error.message : '不允许导航到不安全的协议';
        this.#options.onEvent('browser.navBlocked', `已拦截不安全导航：${message}`);
      }
    });
    wc.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) {
        tab.setLoadError(undefined);
        sync({ loading: true });
      }
    });
    wc.on('did-navigate', (_event, url) => {
      const documentVersion = this.#bumpDocumentVersion(id, tab);
      tab.resetEditDirtiness();
      this.#options.onEvent('browser.navigated', `标签 ${this.#list.indexOf(id) + 1} → ${url}`);
      this.#options.onUrlVisited?.(url);
      this.#options.onOriginZoomNeeded?.(tab, url);
      // 换了页面，上一个页面的图标就不是这个标签的了（和 Chrome 一致）
      sync({ url, favicon: undefined, documentVersion, editDirtiness: 'clean' });
    });
    wc.on('context-menu', (_event, params) => {
      this.#options.onContextMenu?.(tab, params);
    });
    wc.on('update-target-url', (_event, url) => {
      this.#options.onTargetUrl?.(url);
    });
    wc.on('found-in-page', (_event, result) => {
      this.#options.onFoundInPage?.(result);
    });
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame === false) return;
      const documentVersion = this.#bumpDocumentVersion(id, tab);
      this.#options.onUrlVisited?.(url);
      sync({ url, documentVersion });
    });
    // 跨源子帧挂载或导航时主框架同源探针无法覆盖其编辑状态，保守标记 unknown（若已 edited 则保持 edited）
    wc.on('did-frame-navigate', (_event, url, _httpResponseCode, _httpStatusText, isMainFrame) => {
      if (isMainFrame) return;
      const mainUrl = wc.isDestroyed() ? '' : wc.getURL();
      if (isCrossOriginSubframeUrl(mainUrl, url)) {
        this.markEditUnknown(id);
      }
    });
    wc.on('page-favicon-updated', (_event, favicons) => {
      const url = favicons[0];
      if (url) void this.#loadFavicon(id, url);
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
      if (this.#tabs.get(id) === tab) this.#remove(id, false);
    });
  }

  /**
   * 取 favicon 并转成 data URL。
   *
   * 必须在这里取，不能让渲染层直接 `<img src="http://...">`：
   * 1. 渲染层的 CSP 只允许 `img-src 'self' data:`（`src/renderer/index.html`），
   *    远程图标会被静默拦掉，标签条永远只剩地球占位图；
   * 2. 图标请求必须走**这个环境的** session（代理 / Cookie），否则要代理才连得上的
   *    站点取不到图标，还会把请求从应用自己的出口发出去。
   */
  async #loadFavicon(tabId: string, url: string): Promise<void> {
    const dataUrl = await this.#fetchFavicon(url);
    // 取的过程中标签可能已经关了、或者又导航到别处了
    if (!this.#tabs.has(tabId)) return;
    this.#list.update(tabId, { favicon: dataUrl });
    this.#notify();
  }

  async #fetchFavicon(url: string): Promise<string | undefined> {
    return fetchCachedFavicon(this.#favicons, url, {
      ensureNetworkSynced: this.#options.ensureNetworkSynced,
      isDestroyed: () => this.#destroyed,
      fetch: (targetUrl) => this.#options.session.fetch(targetUrl),
      maxBytes: MAX_FAVICON_BYTES,
      maxCache: MAX_FAVICON_CACHE,
    });
  }

  /**
   * 新窗口分流。只有三档会真的进来 —— `default`（`_self`/`_parent`）由 Electron
   * 自己原地导航，具名窗口由 Electron 自己复用，都不会调到 handler（见计划文档 §7.2）。
   */
  #onWindowOpen(details: Electron.HandlerDetails): Electron.WindowOpenHandlerResponse {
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
            const tab = this.create({
              webContents: opts.webContents,
              webPreferences: opts.webPreferences,
              url: details.url,
              activate,
              openedBy: 'popup',
            });
            const collapsed = details.disposition === 'new-window' ? '（弹窗收敛成标签）' : '';
            this.#options.onEvent(
              'tab.opened',
              `${details.disposition} → 标签 ${this.#list.indexOf(tab.id) + 1}${collapsed} ${details.url}`,
            );
            this.#options.onPopup?.(tab.id, details.url);
            const wc = tab.webContents;
            if (!wc) throw new Error('新标签没有可用的 webContents');
            return wc;
          },
        };
      }
      default:
        // 实测到不了这里。纯防御：绝不让页面开出不受 Environment 管控的窗口。
        this.#options.onEvent('popup.denied', `${details.disposition} ${details.url}`);
        return { action: 'deny' };
    }
  }

  #remove(id: string, destroyWebContents: boolean, options: { silent?: boolean } = {}): void {
    const tab = this.#tabs.get(id);
    const listState = this.#list.get(id);
    if (!tab && !listState) return; // 已经处理过（用户关的 / 页面自己关的）

    const wasActive = this.#list.activeId === id;
    // 入「最近关闭」栈：⌘⇧T 靠它。环境整体停掉走的是 silent 那条（`destroy()`），不入栈。
    if (!options.silent) this.#rememberClosedState(tab ? tab.state : listState!);
    this.#tabs.delete(id);
    this.#tabLastActive.delete(id);
    this.#documentVersions.delete(id);
    this.#editSeqs.delete(id);
    this.#controllers.get(id)?.detach();
    this.#controllers.delete(id);
    if (tab) this.#options.onTabDestroyed(id);
    const { empty } = this.#list.remove(id);

    if (tab && wasActive && this.#attached === tab.view) {
      if (this.#options.layers.slotView(this.#attachedSlot) === tab.view) {
        this.#options.layers.setSlot(this.#attachedSlot, undefined);
      }
      this.#attached = undefined;
    }
    if (tab && this.#below === tab.view) this.detachBelow({ restorePage: false });
    if (tab && destroyWebContents) tab.destroy();

    if (options.silent) return;

    if (empty) {
      this.#notify();
      this.#options.onEmpty();
      return;
    }
    if (wasActive) this.#showActive();
    this.#syncThrottling();
    this.#notify();
  }

  /** 记一条「刚关掉的标签」。没有地址的标签（about:blank）不入栈——重开一个空白页没意义。 */
  #rememberClosedState(state: TabState): void {
    if (!state.url || state.url === 'about:blank') return;
    this.#closed.unshift({ url: state.url, title: state.title });
    if (this.#closed.length > CLOSED_STACK_MAX) this.#closed.length = CLOSED_STACK_MAX;
  }

  #peekActive(): Tab | undefined {
    return this.#list.activeId ? this.#tabs.get(this.#list.activeId) : undefined;
  }

  #now(): number {
    return this.#options.now ? this.#options.now() : Date.now();
  }

  #syncThrottling(): void {
    for (const tab of this.#tabs.values()) {
      const unthrottled =
        !this.#throttlingAllowed || this.#leaseActive || this.#attached === tab.view || this.#below === tab.view;
      tab.setBackgroundThrottling(!unthrottled);
    }
  }

  #effectiveViewport(): ViewportRect {
    return this.#options.getViewport?.() ?? this.#viewport;
  }

  #viewportReady(): boolean {
    return this.#options.isViewportReady ? this.#options.isViewportReady() : true;
  }

  #showActive(): void {
    // 没显示在右侧区域就不要往窗口里加视图。
    // 否则后台环境的页面自己开标签时，新视图会盖到当前显示的页面上面。
    if (!this.#visible) return;

    const tab = this.active();
    if (!tab) return;

    // 防止同一 WebContentsView 同时挂在隐藏宿主窗与主窗口
    if (this.#below === tab.view) this.detachBelow({ restorePage: false });

    const bounds = this.#effectiveViewport();
    this.#viewport = bounds;
    const visible = this.#viewVisible && this.#viewportReady();

    this.#attached = tab.view;
    this.#tabLastActive.set(tab.id, this.#now());
    this.#options.layers.setSlot(this.#attachedSlot, tab.view, {
      visible,
      bounds,
    });
    this.#syncThrottling();
    this.#options.onViewChanged();
  }

  #notify(): void {
    if (this.#changeTimer) return;
    this.#changeTimer = setTimeout(() => {
      this.#changeTimer = undefined;
      this.#options.onChanged();
    }, CHANGE_THROTTLE_MS);
  }
}
