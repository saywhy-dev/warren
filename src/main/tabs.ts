import type { BrowserWindow, Session, WebContents } from 'electron';
import type { X509Certificate } from 'node:crypto';
import { TabList, closeAgentOnlySet, closeSet } from './domain/tabs.ts';
import { fetchCachedFavicon, reloadWithNetworkSync } from './env/wake-sync.ts';
import type { BrowserController } from './browser/controller.ts';
import {
  NEW_TAB_URL,
  Tab,
  isCrossOriginSubframeUrl,
  newTabUrl,
  type TabOptions,
  type WebContentsViewConstructor,
} from './tab-entity.ts';
import { wireTabWebContents } from './tab-navigation-wiring.ts';
import { TabViewMount } from './tab-view-mount.ts';
import {
  aggregateTabProcessMetrics,
  canSleepTab,
  isTabUnthrottled,
  pushRecentlyClosed,
  selectSleepableTabIds,
  type SleepBatchOptions,
  type TabProcessMetric,
} from './tab-sleep-policy.ts';
import type { BackgroundHostLike } from './ui/background-host.ts';
import type { WindowLayerManager } from './ui/layer-manager.ts';
import type { EditDirtiness, SpaceId, TabRef, TabState, ViewportRect } from '../shared/types.ts';

export { NEW_TAB_URL, Tab, isCrossOriginSubframeUrl, newTabUrl, type TabOptions };

/** 标签状态变化合并到这个窗口再通知渲染层，否则一次加载会触发十几次全量刷新。 */
const CHANGE_THROTTLE_MS = 100;

/** favicon 要转成 data URL 塞进 TabState，所以必须有上限，别让一个巨大响应卡住主进程。 */
const MAX_FAVICON_BYTES = 256 * 1024;
const MAX_FAVICON_CACHE = 128;

/** 「最近关闭」栈的深度（⌘⇧T 用）。Chrome 是 25，我们用不着那么多。 */
const CLOSED_STACK_MAX = 10;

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
  /** 可选注入点：供无 Electron 单测构建真实 `TabManager`。 */
  viewCtor?: WebContentsViewConstructor;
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
  #mount: TabViewMount;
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
    this.#mount = new TabViewMount({
      layers: options.layers,
      backgroundHost: options.backgroundHost,
      getViewport: options.getViewport,
      isViewportReady: options.isViewportReady,
      onMountChanged: () => this.#syncThrottling(),
      onViewChanged: () => options.onViewChanged(),
      onTouchActive: (tabId) => {
        this.#tabLastActive.set(tabId, this.#now());
      },
    });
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
    return this.#mount.showing;
  }

  /** 当前挂在主窗口上的原生槽位。 */
  get attachedSlot(): 'page' | 'pageSecondary' {
    return this.#mount.attachedSlot;
  }

  /** 视图挂在窗口上、但可能正为渲染层浮层让位。诊断用。 */
  get viewVisible(): boolean {
    return this.#mount.viewVisible;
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
      viewCtor: this.#options.viewCtor,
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
    const tab = this.#tabs.get(id);
    if (!tab) return false;
    const state = tab.state;
    const wc = tab.webContents;
    const allowed = canSleepTab({
      isActive: id === this.#list.activeId,
      allowActive: Boolean(options.allowActive),
      spaceVisible: this.#mount.visible,
      spaceAttached: this.#mount.showing,
      state,
      editDirtiness: tab.editDirtiness ?? this.#list.get(id)?.editDirtiness ?? 'clean',
      devToolsOpened: Boolean(wc && !wc.isDestroyed() && wc.isDevToolsOpened()),
    });
    if (!allowed) return false;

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
    this.#mount.releaseView(tab.view, false);
    tab.destroy();
    this.#notify();
    return true;
  }

  /** 休眠超过指定闲置时长的后台标签（统一经 `tabReclaimDecision` 判定并在销毁前复核）。 */
  sleepIdle(idleMs: number, now = this.#now(), options: SleepBatchOptions = {}): number {
    if (idleMs <= 0) return 0;
    return this.#sleepByThreshold(idleMs, now, options);
  }

  /** 立即休眠当前 Space 内全部可安全释放的非激活标签（统一经 `tabReclaimDecision` 判定）。 */
  sleepAllInactive(options: SleepBatchOptions = {}): number {
    return this.#sleepByThreshold(0, this.#now(), options);
  }

  #sleepByThreshold(idleThresholdMs: number, now: number, options: SleepBatchOptions): number {
    const snapshots = [...this.#tabs.values()].map((tab) => ({
      id: tab.id,
      state: tab.state,
      editDirtiness: tab.editDirtiness,
    }));
    const { allowActive, ids } = selectSleepableTabIds(snapshots, {
      envId: this.#options.envId,
      activeId: this.#list.activeId,
      spaceVisible: this.#mount.visible,
      spaceAttached: this.#mount.showing,
      leaseActive: this.#leaseActive,
      idleThresholdMs,
      now,
      lastActiveMonoMs: (id) => this.tabLastActiveMonoMs(id),
      options,
    });
    let slept = 0;
    for (const id of ids) {
      if (this.sleep(id, { allowActive })) slept += 1;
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
  tabProcessMetrics(): TabProcessMetric[] {
    return aggregateTabProcessMetrics(this.#list.list, this.#list.activeId, (id) => {
      const live = this.#tabs.get(id);
      if (!live) return undefined;
      const wc = live.webContents;
      return {
        id,
        state: live.state,
        editDirtiness: live.editDirtiness,
        osProcessId: live.osProcessId,
        devToolsOpened: Boolean(wc && !wc.isDestroyed() && wc.isDevToolsOpened()),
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
      viewCtor: options.viewCtor ?? this.#options.viewCtor,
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

  attachBelow(): boolean {
    const tab = this.active();
    return tab ? this.#mount.attachBelow(tab.view) : false;
  }

  /** 摘掉 `attachBelow` 挂上去的那个视图；若属于当前显示中的 Space 且被浮层让开时借走的，用完归还主窗口 `'page'` 槽。 */
  detachBelow(options?: { restorePage?: boolean }): void {
    this.#mount.detachBelow(this.#peekActive()?.view, options);
  }

  get attachedBelow(): boolean {
    return this.#mount.attachedBelow;
  }

  setViewport(bounds: ViewportRect): void {
    this.#mount.setViewport(bounds, this.#peekActive()?.view);
  }

  setViewVisible(visible: boolean): void {
    this.#mount.setViewVisible(visible, this.#peekActive()?.view);
  }

  /** 把当前标签的视图放进指定原生槽位（默认 `'page'`，双面同屏 Agent 槽为 `'pageSecondary'`）。 */
  attach(slot: 'page' | 'pageSecondary' = 'page'): void {
    this.#mount.attach(slot, () => this.active());
  }

  detach(): void {
    this.#mount.detach();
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
    wireTabWebContents(tab, {
      window: this.#options.window,
      indexOf: (tabId) => this.#list.indexOf(tabId),
      updateState: (tabId, patch) => this.#list.update(tabId, patch),
      notify: () => this.#notify(),
      bumpDocumentVersion: (tabId, target) => this.#bumpDocumentVersion(tabId, target),
      markEditUnknown: (tabId) => {
        this.markEditUnknown(tabId);
      },
      loadFavicon: (tabId, url) => this.#loadFavicon(tabId, url),
      createPopupTab: (opts) => this.create(opts),
      isCurrentTab: (tabId, target) => this.#tabs.get(tabId) === target,
      onDestroyed: (tabId) => this.#remove(tabId, false),
      onEvent: (type, message) => this.#options.onEvent(type, message),
      onPopup: this.#options.onPopup,
      onUrlVisited: this.#options.onUrlVisited,
      onOriginZoomNeeded: this.#options.onOriginZoomNeeded,
      onContextMenu: this.#options.onContextMenu,
      onTargetUrl: this.#options.onTargetUrl,
      onFoundInPage: this.#options.onFoundInPage,
      onBeforeInput: this.#options.onBeforeInput,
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
    const dataUrl = await fetchCachedFavicon(this.#favicons, url, {
      ensureNetworkSynced: this.#options.ensureNetworkSynced,
      isDestroyed: () => this.#destroyed,
      fetch: (targetUrl) => this.#options.session.fetch(targetUrl),
      maxBytes: MAX_FAVICON_BYTES,
      maxCache: MAX_FAVICON_CACHE,
    });
    // 取的过程中标签可能已经关了、或者又导航到别处了
    if (!this.#tabs.has(tabId)) return;
    this.#list.update(tabId, { favicon: dataUrl });
    this.#notify();
  }

  #remove(id: string, destroyWebContents: boolean, options: { silent?: boolean } = {}): void {
    const tab = this.#tabs.get(id);
    const listState = this.#list.get(id);
    if (!tab && !listState) return; // 已经处理过（用户关的 / 页面自己关的）

    const wasActive = this.#list.activeId === id;
    // 入「最近关闭」栈：⌘⇧T 靠它。环境整体停掉走的是 silent 那条（`destroy()`），不入栈。
    if (!options.silent) pushRecentlyClosed(this.#closed, tab ? tab.state : listState!, CLOSED_STACK_MAX);
    this.#tabs.delete(id);
    this.#tabLastActive.delete(id);
    this.#documentVersions.delete(id);
    this.#editSeqs.delete(id);
    this.#controllers.get(id)?.detach();
    this.#controllers.delete(id);
    if (tab) this.#options.onTabDestroyed(id);
    const { empty } = this.#list.remove(id);

    if (tab) this.#mount.releaseView(tab.view, wasActive);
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

  #peekActive(): Tab | undefined {
    return this.#list.activeId ? this.#tabs.get(this.#list.activeId) : undefined;
  }

  #now(): number {
    return this.#options.now ? this.#options.now() : Date.now();
  }

  #syncThrottling(): void {
    for (const tab of this.#tabs.values()) {
      const unthrottled = isTabUnthrottled({
        throttlingAllowed: this.#throttlingAllowed,
        leaseActive: this.#leaseActive,
        isAttached: this.#mount.isViewAttached(tab.view),
        isBelow: this.#mount.isViewBelow(tab.view),
      });
      tab.setBackgroundThrottling(!unthrottled);
    }
  }

  #showActive(): void {
    this.#mount.showActive(() => this.active());
  }

  #notify(): void {
    if (this.#changeTimer) return;
    this.#changeTimer = setTimeout(() => {
      this.#changeTimer = undefined;
      this.#options.onChanged();
    }, CHANGE_THROTTLE_MS);
  }
}
