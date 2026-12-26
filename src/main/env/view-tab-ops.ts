/**
 * 视图协调器下的双空间 `TabManager` 工厂、控制器接线、标签 CRUD 与代际双校验 `snapshotTarget`（零运行时 electron 依赖）。
 */
import type { BrowserWindow, Session, WebContents } from 'electron';
import type { X509Certificate } from 'node:crypto';
import type { BrowserController } from '../browser/controller.ts';
import type { EnvPending } from '../browser/pending.ts';
import { redactUrl } from '../../shared/redact.ts';
import { makeEvent } from '../domain/environment.ts';
import type { Store } from '../store.ts';
import { TabManager, newTabUrl, type Tab, type TabListItem } from '../tabs.ts';
import type { BackgroundHostLike } from '../ui/background-host.ts';
import type { WindowLayerManager } from '../ui/layer-manager.ts';
import { shouldAttachSecondaryOnTabCreate } from '../ui/layer-order.ts';
import { validateNavigationUrl } from '../../shared/validation.ts';
import type {
  FindInPageResult,
  PluginBusEventType,
  SnapshotRequestOptions,
  SpaceId,
  SpaceLayoutMode,
  TabRef,
  VersionedSnapshotResult,
  ViewportRect,
} from '../../shared/types.ts';
import type { LeaseCoordinator } from './lease-coordinator.ts';
import type { EnvLifecycle } from './lifecycle.ts';
import type { EnvSessionFactory } from './session-factory.ts';
import { matchesExpectedPageKey } from './target-resolver.ts';

export interface ViewTabOpsDeps {
  window: BrowserWindow;
  layers: WindowLayerManager;
  backgroundHost: BackgroundHostLike;
  store: Pick<Store, 'record' | 'recordUrlHistory'>;
  sessions: Pick<
    EnvSessionFactory,
    'attachTabTelemetry' | 'detachTabTelemetry' | 'lastActivityAt' | 'inFlightCount' | 'lastNavigationError'
  >;
  getLifecycle: () => Pick<
    EnvLifecycle,
    'spaceManager' | 'activeSpaceOf' | 'touch' | 'rememberTabs' | 'onSpaceEmpty' | 'isTabThrottlingEnabled'
  > &
    Partial<Pick<EnvLifecycle, 'monoNow' | 'ensureNetworkSynced'>>;
  getLeases: () => Pick<LeaseCoordinator, 'showVisualAction' | 'touchAgentSession'> &
    Partial<Pick<LeaseCoordinator, 'clearVisualTraces'>>;
  getSelected: () => string | undefined;
  getLayoutMode: () => SpaceLayoutMode;
  getBoundsFor: (id: string, space: SpaceId) => ViewportRect;
  onChange: () => void;
  onAfterTabChange: (id: string) => void;
  onReconcileDisplay: (id: string) => { exitedSplit: boolean };
  onApplyOriginZoom: (id: string, tab: Tab, url: string) => void;
  onContextMenu: (id: string, space: SpaceId, tab: Tab, params: Electron.ContextMenuParams) => void;
  onTargetUrl?: (payload: { envId: string; url: string }) => void;
  onFindResult?: (result: FindInPageResult) => void;
  onPluginShortcutInput?: (event: Electron.Event, input: Electron.Input) => boolean;
  onTabDestroyed: (tabId: string) => void;
  emitBusEvent: (type: PluginBusEventType, environmentId: string, payload: Record<string, unknown>) => void;
  createBrowserController: (
    wc: WebContents,
    ctx: ConstructorParameters<typeof BrowserController>[1],
  ) => BrowserController;
}

function targetChangedError(): Error & { code: string } {
  return Object.assign(new Error('TARGET_CHANGED: 页面已切换或刷新'), { code: 'TARGET_CHANGED' });
}

function readTabState(manager: TabManager, tabId: string): TabListItem | undefined {
  return typeof manager.stateFor === 'function'
    ? manager.stateFor(tabId)
    : manager.list().find((item) => item.id === tabId);
}

function peekControllerById(manager: TabManager, tabId: string): BrowserController | undefined {
  if (typeof manager.peekControllerFor === 'function') return manager.peekControllerFor(tabId);
  const peekedTab = typeof manager.peekTab === 'function' ? manager.peekTab(tabId) : undefined;
  if (peekedTab && 'controller' in peekedTab) {
    return (peekedTab as { controller?: BrowserController }).controller;
  }
  return manager.activeId === tabId ? manager.peekController() : undefined;
}

function resolveSnapshotTarget(
  tabs: TabManager,
  id: string,
  space: SpaceId,
  expected: SnapshotRequestOptions['expectedKey'],
): { tabId: string; version: number; controller: BrowserController } {
  const targetTabId = expected?.tabId !== undefined ? tabs.resolveRef(expected.tabId) : (tabs.activeId ?? undefined);
  if (!targetTabId) {
    if (expected?.tabId !== undefined) throw targetChangedError();
    throw Object.assign(new Error(`TAB_NOT_ACTIVE: ${space === 'agent' ? 'Agent 空间' : '当前空间'}暂无活动标签`), {
      code: 'TAB_NOT_ACTIVE',
    });
  }
  const beforeState = readTabState(tabs, targetTabId);
  if (!beforeState) {
    if (expected?.tabId !== undefined) throw targetChangedError();
    throw Object.assign(new Error(`TAB_NOT_ACTIVE: ${space === 'agent' ? 'Agent 空间' : '当前空间'}暂无活动标签`), {
      code: 'TAB_NOT_ACTIVE',
    });
  }
  const version = beforeState.documentVersion ?? 1;
  if (!matchesExpectedPageKey({ envId: id, spaceId: space, tabId: targetTabId, documentVersion: version }, expected)) {
    throw targetChangedError();
  }
  if (beforeState.sleeping) {
    throw Object.assign(new Error(`TAB_SLEEPING: 目标标签 ${targetTabId} 当前处于休眠状态，请先唤醒后再读取快照`), {
      code: 'TAB_SLEEPING',
    });
  }
  const controller = peekControllerById(tabs, targetTabId);
  if (!controller) {
    throw Object.assign(new Error(`TAB_NOT_ACTIVE: 目标标签 ${targetTabId} 尚未就绪或不可用`), {
      code: 'TAB_NOT_ACTIVE',
    });
  }
  return { tabId: targetTabId, version, controller };
}

export class ViewTabOps {
  #deps: ViewTabOpsDeps;

  constructor(deps: ViewTabOpsDeps) {
    this.#deps = deps;
  }

  /** 为指定环境与 Space 构建 `TabManager`，接入遥测、总线事件、缩放到位与右键菜单。 */
  createSpaceManager(
    id: string,
    space: SpaceId,
    ses: Session,
    trustedCa: X509Certificate | (() => X509Certificate | undefined) | undefined,
    pending: EnvPending,
  ): TabManager {
    return new TabManager({
      envId: id,
      space,
      window: this.#deps.window,
      layers: this.#deps.layers,
      backgroundHost: this.#deps.backgroundHost,
      getViewport: () => this.#deps.getBoundsFor(id, space),
      isViewportReady: () => this.#deps.layers.isViewportReady(),
      session: ses,
      trustedCa,
      ensureNetworkSynced: () => this.#deps.getLifecycle().ensureNetworkSynced?.(id) ?? Promise.resolve(),
      throttleBackgroundTabs: this.#deps.getLifecycle().isTabThrottlingEnabled?.() ?? true,
      now: () => this.#deps.getLifecycle().monoNow?.() ?? performance.now(),
      onChanged: () => {
        this.#deps.onChange();
        this.#deps.getLifecycle().rememberTabs(id);
      },
      onViewChanged: () => {
        if (this.#deps.getSelected() !== id) return;
        if (this.#deps.getLayoutMode() === 'split' || this.#deps.getLifecycle().activeSpaceOf(id) === space) {
          const { exitedSplit } = this.#deps.onReconcileDisplay(id);
          if (exitedSplit) this.#deps.onChange();
        }
      },
      onEmpty: () => this.#deps.getLifecycle().onSpaceEmpty(id, space),
      onEvent: (type, message) => {
        this.#deps.store.record(makeEvent(type, message, 'system', id));
        this.#deps.onChange();
      },
      onPopup: (tabId, url) => {
        const index =
          (this.#deps
            .getLifecycle()
            .spaceManager(id, space)
            ?.list()
            .findIndex((tab) => tab.id === tabId) ?? -1) + 1;
        pending.notePopup({ tabId, index, url, at: new Date().toISOString() });
        this.#deps.emitBusEvent('tab.created', id, { tabId, space, url: redactUrl(url) });
      },
      onUrlVisited: (url) => this.#deps.store.recordUrlHistory(url),
      onOriginZoomNeeded: (tab, url) => this.#deps.onApplyOriginZoom(id, tab, url),
      onTargetUrl: (url) => {
        if (this.#deps.getSelected() === id && this.#deps.getLifecycle().activeSpaceOf(id) === space) {
          this.#deps.onTargetUrl?.({ envId: id, url });
        }
      },
      onFoundInPage: (result) => {
        this.#deps.onFindResult?.({
          envId: id,
          requestId: result.requestId,
          activeMatchOrdinal: result.activeMatchOrdinal,
          matches: result.matches,
          finalUpdate: result.finalUpdate,
        });
      },
      onContextMenu: (tab, params) => {
        this.#deps.onContextMenu(id, space, tab, params);
      },
      onBeforeInput: (event, input) => Boolean(this.#deps.onPluginShortcutInput?.(event, input)),
      createController: (tabId, wc) => this.#createTabController(id, space, tabId, wc, pending),
      onTabDestroyed: (tabId) => {
        this.#deps.sessions.detachTabTelemetry(tabId);
        this.#deps.onTabDestroyed(tabId);
      },
    });
  }

  #createTabController(
    id: string,
    space: SpaceId,
    tabId: string,
    wc: WebContents,
    pending: EnvPending,
  ): BrowserController {
    try {
      this.#deps.sessions.attachTabTelemetry(id, tabId, wc);
    } catch (err) {
      // 遥测挂不上不能影响环境启动
      console.warn('[view-coordinator] attachTabTelemetry failed:', err instanceof Error ? err.message : String(err));
    }
    wc.on('did-navigate', (_event, url) => {
      if (space === 'agent') this.#deps.getLeases().clearVisualTraces?.(id);
      this.#deps.emitBusEvent('nav.committed', id, { tabId, space, url: redactUrl(url) });
    });
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) {
        if (space === 'agent') this.#deps.getLeases().clearVisualTraces?.(id);
        this.#deps.emitBusEvent('nav.committed', id, { tabId, space, url: redactUrl(url) });
      }
    });
    const controller = this.#deps.createBrowserController(wc, {
      envId: id,
      tabId,
      tabIndex: () =>
        this.#deps
          .getLifecycle()
          .spaceManager(id, space)
          ?.list()
          .findIndex((tab) => tab.id === tabId) ?? -1,
      pending: pending.sinkFor(wc),
      lastActivityAt: () => this.#deps.sessions.lastActivityAt(tabId),
      inFlightCount: () => this.#deps.sessions.inFlightCount(tabId),
      lastNavigationError: () => this.#deps.sessions.lastNavigationError(tabId),
      downloadById: (downloadId: string) => pending.downloadById(downloadId),
      record: (type: string, message: string) => this.#deps.store.record(makeEvent(type, message, 'agent', id)),
      ensureNetworkSynced: () => this.#deps.getLifecycle().ensureNetworkSynced?.(id) ?? Promise.resolve(),
      onVisualAction: (action: Parameters<LeaseCoordinator['showVisualAction']>[1]) => {
        if (space === 'agent') this.#deps.getLeases().showVisualAction(id, action);
      },
      onEditDirty: () => {
        this.#deps.getLifecycle().spaceManager(id, space)?.markEdited(tabId);
      },
    });
    controller.attach();
    return controller;
  }

  controllerFor(id: string, ref?: TabRef, space: SpaceId = 'agent'): BrowserController {
    this.#deps.getLifecycle().touch(id);
    if (space === 'agent') this.#deps.getLeases().touchAgentSession?.(id);
    const tabs = this.#deps.getLifecycle().spaceManager(id, space);
    if (!tabs) throw Object.assign(new Error(`environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
    if (space === 'agent' && !tabs.active()) {
      const visibleUrl = this.#deps.getLifecycle().spaceManager(id, 'person')?.active()?.state.url;
      tabs.create({ url: visibleUrl || newTabUrl(id) });
      if (
        shouldAttachSecondaryOnTabCreate({
          envId: id,
          selectedEnvId: this.#deps.getSelected(),
          layoutMode: this.#deps.getLayoutMode(),
          space,
        })
      ) {
        this.#deps.onReconcileDisplay(id);
      }
    }
    const controller = tabs.controllerFor(ref);
    if (!controller) {
      if (ref !== undefined) {
        throw Object.assign(
          new Error(
            `固定或指定的标签 ${String(ref)} 已关闭或不存在（请运行 warren tab list ${id} 重新选择，绝不静默切换其他标签）`,
          ),
          { code: 'TAB_GONE' },
        );
      }
      throw Object.assign(new Error(`tab not found: ${String(ref ?? 'active')}`), { code: 'TAB_NOT_FOUND' });
    }
    return controller;
  }

  tabsOf(id: string, space?: SpaceId): TabListItem[] {
    return this.#deps.getLifecycle().spaceManager(id, space)?.list() ?? [];
  }

  newTab(
    id: string,
    url?: string,
    options: { activate?: boolean; openedBy?: 'human' | 'agent' | 'popup' } = {},
    space: SpaceId = this.#deps.getLifecycle().activeSpaceOf(id),
  ): TabListItem {
    const tabs = this.#requireTabs(id, space);
    const target =
      url === undefined ? newTabUrl(id) : url === '' ? '' : validateNavigationUrl(url, { allowViewSource: true });
    const tab = tabs.create({
      url: target,
      activate: options.activate ?? true,
      openedBy: options.openedBy ?? (space === 'agent' ? 'agent' : 'human'),
    });
    this.#deps.store.record(makeEvent('tab.created', `${id} 新建标签：${target}`, 'human', id));
    this.#deps.emitBusEvent('tab.created', id, { tabId: tab.id, space, url: redactUrl(target) });
    this.#deps.onAfterTabChange(id);
    return tabs.item(tab.id);
  }

  muteTab(id: string, space: SpaceId, ref: TabRef, muted: boolean): TabListItem {
    const tab = this.#requireTabs(id, space).setMuted(ref, muted);
    if (!tab) throw Object.assign(new Error(`tab not found: ${String(ref)}`), { code: 'TAB_NOT_FOUND' });
    this.#deps.store.record(makeEvent('tab.muted', `${id} 标签 ${ref} ${muted ? '静音' : '取消静音'}`, 'human', id));
    this.#deps.onAfterTabChange(id);
    return tab;
  }

  sleepTab(id: string, space: SpaceId, ref: TabRef): boolean {
    const slept = this.#requireTabs(id, space).sleep(ref);
    if (slept) {
      this.#deps.store.record(makeEvent('tab.slept', `${id} 标签 ${ref} 进入休眠释放内存`, 'human', id));
      this.#deps.onAfterTabChange(id);
    }
    return slept;
  }

  reorderTab(id: string, space: SpaceId, from: number, to: number): TabListItem[] {
    const tabs = this.#requireTabs(id, space);
    if (!tabs.reorder(from, to)) {
      throw Object.assign(new Error(`tab index out of range: ${from} → ${to}`), { code: 'BAD_REQUEST' });
    }
    this.#deps.store.record(makeEvent('tab.reordered', `${id} 标签 ${from + 1} → ${to + 1}`, 'human', id));
    this.#deps.onAfterTabChange(id);
    return tabs.list();
  }

  closeTabs(id: string, space: SpaceId, ref: TabRef, mode: 'others' | 'right'): void {
    this.#requireTabs(id, space).closeMany(ref, mode);
    this.#deps.onAfterTabChange(id);
  }

  closeAgentTabs(id: string, space: SpaceId): number {
    const closed = this.#requireTabs(id, space).closeAgentOpened();
    if (closed > 0) this.#deps.onAfterTabChange(id);
    return closed;
  }

  reopenTab(id: string, space: SpaceId = this.#deps.getLifecycle().activeSpaceOf(id)): TabListItem {
    const tabs = this.#requireTabs(id, space);
    const tab = tabs.reopen();
    if (!tab) throw Object.assign(new Error('没有可重新打开的标签'), { code: 'TAB_NOT_FOUND' });
    this.#deps.store.record(makeEvent('tab.reopened', `${id} 重新打开标签`, 'human', id));
    this.#deps.onAfterTabChange(id);
    return tabs.item(tab.id);
  }

  selectTab(id: string, space: SpaceId, ref: TabRef): TabListItem {
    const tabs = this.#requireTabs(id, space);
    const tab = tabs.select(ref);
    if (!tab) throw Object.assign(new Error(`tab not found: ${String(ref)}`), { code: 'TAB_NOT_FOUND' });
    this.#deps.store.record(
      makeEvent(
        'tab.selected',
        `${id} 切到标签 ${tabs.list().findIndex((item) => item.id === tab.id) + 1}`,
        'human',
        id,
      ),
    );
    this.#deps.onAfterTabChange(id);
    const item = tabs.item(tab.id);
    this.#deps.emitBusEvent('tab.activated', id, {
      tabId: tab.id,
      space,
      url: redactUrl(item.url),
      title: item.title,
    });
    return item;
  }

  closeTab(id: string, space: SpaceId, ref: TabRef): void {
    const tabs = this.#requireTabs(id, space);
    if (!tabs.close(ref)) throw Object.assign(new Error(`tab not found: ${String(ref)}`), { code: 'TAB_NOT_FOUND' });
    this.#deps.onAfterTabChange(id);
  }

  /** 带目标代际双校验的只读快照采集：严禁唤醒休眠标签、自动新建标签或刷新闲置活跃态。 */
  async snapshotTarget(id: string, space: SpaceId, options?: SnapshotRequestOptions): Promise<VersionedSnapshotResult> {
    const tabs = this.#deps.getLifecycle().spaceManager(id, space);
    if (!tabs) {
      throw Object.assign(new Error(`ENV_NOT_RUNNING: environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
    }
    const expected = options?.expectedKey;
    if (
      (expected?.envId !== undefined && expected.envId !== id) ||
      (expected?.spaceId !== undefined && expected.spaceId !== space)
    ) {
      throw targetChangedError();
    }
    const { tabId, version, controller } = resolveSnapshotTarget(tabs, id, space, expected);
    const url = controller.currentUrl();
    const title = await controller.title();
    const nodes = await controller.snapshot();

    const afterTabs = this.#deps.getLifecycle().spaceManager(id, space);
    const afterState = afterTabs ? readTabState(afterTabs, tabId) : undefined;
    if (
      !afterTabs ||
      !afterState ||
      afterState.sleeping ||
      (expected?.tabId === undefined && afterTabs.activeId !== tabId) ||
      (afterState.documentVersion ?? 1) !== version ||
      controller.currentUrl() !== url
    ) {
      throw targetChangedError();
    }
    return {
      url,
      title,
      nodes,
      actualKey: { envId: id, spaceId: space, tabId, documentVersion: afterState.documentVersion ?? 1 },
      capturedAt: new Date().toISOString(),
      ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
    };
  }

  #requireTabs(id: string, space: SpaceId = this.#deps.getLifecycle().activeSpaceOf(id)): TabManager {
    const tabs = this.#deps.getLifecycle().spaceManager(id, space);
    if (!tabs) throw Object.assign(new Error(`environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
    return tabs;
  }
}
