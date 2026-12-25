/**
 * 页面级操作与按域偏好编排器（零原生层序耦合、零运行时 electron 依赖）：
 * 收口导航/刷新、页内查找、缩放/模拟视口预设、下载/打印/另存为与右键菜单意图分发。
 * 需要同步容器几何或护盾矩形时，仅通过 `onGeometryChanged` 窄回调通知 `EnvViewCoordinator`。
 */
import type { BrowserController } from '../browser/controller.ts';
import {
  getDownloadPath as defaultGetDownloadPath,
  listDownloads as defaultListDownloads,
} from '../browser/downloads.ts';
import { buildPageContextMenu, type PageContextSnapshot } from '../browser-context-menu.ts';
import { makeEvent } from '../domain/environment.ts';
import type { Store } from '../store.ts';
import type { Tab, TabListItem } from '../tabs.ts';
import type {
  DownloadItemInfo,
  FindInPageResult,
  NativeMenuItem,
  NavigationAction,
  NavigationState,
  SpaceId,
  TabRef,
  TabState,
  ViewportPresetId,
  ViewportRect,
} from '../../shared/types.ts';
import { validateNavigationUrl } from '../../shared/validation.ts';
import { computeSimulatedPageBounds } from '../../shared/viewport-presets.ts';

export interface PageOpsTabManagerLike {
  readonly activeId?: string;
  active(): Tab | undefined;
  peekActive(): Tab | undefined;
  peekController(): BrowserController | undefined;
  controller(): BrowserController | undefined;
  controllerFor(ref?: TabRef): BrowserController | undefined;
  activeState(): TabState | undefined;
  setViewport(viewport: ViewportRect): void;
  reload(ref: TabRef, options?: { hard?: boolean; expectedDocumentVersion?: number }): TabListItem;
}

export interface PageOpsPlatformDeps {
  saveDialog?: (options: {
    title: string;
    defaultPath: string;
    filters: Array<{ name: string; extensions: string[] }>;
  }) => Promise<{ canceled: boolean; filePath?: string }>;
  writeClipboardText?: (text: string) => void;
  showItemInFolder?: (filePath: string) => void;
  popupNativeMenu?: (items: NativeMenuItem[]) => Promise<string | null>;
  listDownloads?: (envId?: string) => DownloadItemInfo[];
  getDownloadPath?: (downloadId: string) => string | undefined;
}

export interface PageOpsDeps {
  store: Pick<Store, 'domainPref' | 'setDomainPref' | 'record'>;
  getSpaceManager: (envId: string, space?: SpaceId) => PageOpsTabManagerLike | undefined;
  getActiveSpace: (envId: string) => SpaceId;
  getContainerRect: (envId: string, space: SpaceId) => ViewportRect;
  onGeometryChanged: (envId: string, space: SpaceId) => void;
  ensureController: (envId: string, ref: TabRef | undefined, space: SpaceId) => BrowserController;
  newTab: (
    envId: string,
    url?: string,
    options?: { activate?: boolean; openedBy?: 'human' | 'agent' | 'popup' },
    space?: SpaceId,
  ) => TabListItem;
  inspectAt: (envId: string, space: SpaceId, x: number, y: number) => void;
  leases: {
    assertHumanAgentWritable(envId: string): void;
    canHumanNavigate(envId: string, space: SpaceId): boolean;
  };
  onChange: () => void;
  onDomainPrefsChanged?: (envId: string) => void;
  onPagePrefsChanged?: (envId?: string) => void;
  onFindResult?: (result: FindInPageResult) => void;
  ensureNetworkSynced?: (envId: string) => Promise<void>;
  defaultViewport?: ViewportPresetId;
  platform?: PageOpsPlatformDeps;
}

export interface PageContextIntentInput {
  x: number;
  y: number;
  pageURL: string;
  linkURL?: string;
  srcURL?: string;
  canNavigate: boolean;
}

export type PageContextMenuIntent =
  | { kind: 'openTab'; url: string }
  | { kind: 'blocked'; url: string; error: string }
  | { kind: 'copyText'; text: string }
  | { kind: 'copyImage'; x: number; y: number }
  | { kind: 'downloadUrl'; url: string }
  | { kind: 'edit'; op: 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll' }
  | { kind: 'navigate'; action: NavigationAction }
  | { kind: 'saveAs' }
  | { kind: 'print' }
  | { kind: 'inspect'; x: number; y: number }
  | { kind: 'none' };

/**
 * 纯函数将右键菜单项 ID 解析为带安全校验的动作意图（无 Electron 依赖）。
 * - `link:openTab` / `image:openTab` / `page:viewSource` 复用 `validateNavigationUrl(..., { allowViewSource: true })`；
 * - 危险协议返回 `{ kind: 'blocked', ... }`，绝不派发打开标签动作。
 */
export function resolveContextMenuIntent(picked: string | null, input: PageContextIntentInput): PageContextMenuIntent {
  if (!picked) return { kind: 'none' };
  const safeOpenTab = (rawUrl: string | undefined): PageContextMenuIntent => {
    if (!input.canNavigate || !rawUrl) return { kind: 'none' };
    try {
      return { kind: 'openTab', url: validateNavigationUrl(rawUrl, { allowViewSource: true }) };
    } catch (error) {
      return { kind: 'blocked', url: rawUrl, error: error instanceof Error ? error.message : String(error) };
    }
  };

  switch (picked) {
    case 'link:openTab':
      return safeOpenTab(input.linkURL);
    case 'link:copy':
      return input.linkURL ? { kind: 'copyText', text: input.linkURL } : { kind: 'none' };
    case 'image:openTab':
      return safeOpenTab(input.srcURL);
    case 'image:copy':
      return { kind: 'copyImage', x: input.x, y: input.y };
    case 'image:copyUrl':
      return input.srcURL ? { kind: 'copyText', text: input.srcURL } : { kind: 'none' };
    case 'image:saveAs':
      return input.srcURL ? { kind: 'downloadUrl', url: input.srcURL } : { kind: 'none' };
    case 'edit:undo':
      return { kind: 'edit', op: 'undo' };
    case 'edit:redo':
      return { kind: 'edit', op: 'redo' };
    case 'edit:cut':
      return { kind: 'edit', op: 'cut' };
    case 'edit:copy':
      return { kind: 'edit', op: 'copy' };
    case 'edit:paste':
      return { kind: 'edit', op: 'paste' };
    case 'edit:selectAll':
      return { kind: 'edit', op: 'selectAll' };
    case 'nav:back':
      return input.canNavigate ? { kind: 'navigate', action: { kind: 'back' } } : { kind: 'none' };
    case 'nav:forward':
      return input.canNavigate ? { kind: 'navigate', action: { kind: 'forward' } } : { kind: 'none' };
    case 'nav:reload':
      return input.canNavigate ? { kind: 'navigate', action: { kind: 'reload' } } : { kind: 'none' };
    case 'nav:hardReload':
      return input.canNavigate ? { kind: 'navigate', action: { kind: 'hardReload' } } : { kind: 'none' };
    case 'page:saveAs':
      return { kind: 'saveAs' };
    case 'page:print':
      return { kind: 'print' };
    case 'page:viewSource': {
      if (!input.canNavigate || !input.pageURL || input.pageURL.startsWith('view-source:')) {
        return { kind: 'none' };
      }
      return safeOpenTab(`view-source:${input.pageURL}`);
    }
    case 'devtools:inspect':
      return input.canNavigate ? { kind: 'inspect', x: input.x, y: input.y } : { kind: 'none' };
    default:
      return { kind: 'none' };
  }
}

export class PageOps {
  #deps: PageOpsDeps;
  #presets = new Map<string, ViewportPresetId>();
  #defaultViewport: ViewportPresetId;

  constructor(deps: PageOpsDeps) {
    this.#deps = deps;
    this.#defaultViewport = deps.defaultViewport ?? 'auto';
  }

  setDefaultViewport(preset: ViewportPresetId): void {
    this.#defaultViewport = preset;
  }

  navState(id: string, space: SpaceId = this.#deps.getActiveSpace(id)): NavigationState | undefined {
    const tabs = this.#deps.getSpaceManager(id, space);
    if (!tabs) return undefined;
    const controller = tabs.peekController();
    if (controller) return controller.navigationState();
    const state = tabs.activeState();
    if (!state) return undefined;
    return {
      url: state.url,
      canGoBack: false,
      canGoForward: false,
      loading: false,
    };
  }

  humanNavigate(id: string, action: NavigationAction, space: SpaceId = this.#deps.getActiveSpace(id)): NavigationState {
    if (space === 'agent') this.#deps.leases.assertHumanAgentWritable(id);
    const safeAction: NavigationAction =
      action.kind === 'goto' ? { ...action, url: validateNavigationUrl(action.url) } : action;
    const controller = this.#deps.ensureController(id, undefined, space);
    const dispatch = () => {
      const warn = (err: unknown) => {
        console.error(
          `[page-ops] humanNavigate(${id}, ${safeAction.kind}) failed:`,
          err instanceof Error ? err.message : String(err),
        );
      };
      if (safeAction.kind === 'back') controller.goBack();
      else if (safeAction.kind === 'forward') controller.goForward();
      else if (safeAction.kind === 'goto') void controller.navigate(safeAction.url).catch(warn);
      else if (safeAction.kind === 'hardReload') void controller.hardReload().catch(warn);
      else void controller.reload().catch(warn);
    };
    if (this.#deps.ensureNetworkSynced) {
      void this.#deps.ensureNetworkSynced(id).then(dispatch, (err: unknown) => {
        console.error(
          `[page-ops] humanNavigate(${id}, ${safeAction.kind}) blocked by network sync failure:`,
          err instanceof Error ? err.message : String(err),
        );
      });
    } else {
      dispatch();
    }
    const detail = safeAction.kind === 'goto' ? `goto ${safeAction.url}` : safeAction.kind;
    this.#deps.store.record(makeEvent('browser.navigated', `human ${detail} on ${id}`, 'human', id));
    return controller.navigationState();
  }

  /** 对指定标签直接执行刷新（校验存在性、文档代际与 Agent Space 控制权门控，绝不切换当前激活标签）。 */
  async reloadTab(
    id: string,
    space: SpaceId,
    ref: TabRef,
    options?: { hard?: boolean; expectedDocumentVersion?: number },
  ): Promise<TabListItem> {
    if (space === 'agent') this.#deps.leases.assertHumanAgentWritable(id);
    await this.#deps.ensureNetworkSynced?.(id);
    const tabs = this.#requireTabs(id, space);
    const item = tabs.reload(ref, {
      hard: options?.hard,
      expectedDocumentVersion: options?.expectedDocumentVersion,
    });
    this.#deps.store.record(
      makeEvent(
        'browser.navigated',
        `human ${options?.hard ? 'hardReload' : 'reload'} tab ${item.id} on ${id}`,
        'human',
        id,
      ),
    );
    this.#deps.onChange();
    return item;
  }

  findInPage(id: string, space: SpaceId, text: string, options: { forward?: boolean; findNext?: boolean } = {}): void {
    const wc = this.#deps.getSpaceManager(id, space)?.active()?.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (!text) {
      wc.stopFindInPage('clearSelection');
      this.#deps.onFindResult?.({ envId: id, requestId: 0, activeMatchOrdinal: 0, matches: 0, finalUpdate: true });
      return;
    }
    wc.findInPage(text, {
      forward: options.forward ?? true,
      findNext: options.findNext ?? false,
    });
  }

  stopFindInPage(id: string, space: SpaceId): void {
    const wc = this.#deps.getSpaceManager(id, space)?.peekActive()?.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.stopFindInPage('clearSelection');
  }

  setZoom(id: string, space: SpaceId, mode: 'in' | 'out' | 'reset' | number): { factor: number } {
    const wc = this.#deps.getSpaceManager(id, space)?.active()?.webContents;
    if (!wc || wc.isDestroyed()) return { factor: 1 };
    const current = wc.getZoomFactor() || 1;
    let next = current;
    if (mode === 'reset') next = 1;
    else if (mode === 'in') next = Math.min(3, Math.round((current + 0.1) * 100) / 100);
    else if (mode === 'out') next = Math.max(0.5, Math.round((current - 0.1) * 100) / 100);
    else if (typeof mode === 'number' && Number.isFinite(mode)) {
      next = Math.max(0.25, Math.min(5, Math.round(mode * 100) / 100));
    }
    wc.setZoomFactor(next);
    const origin = originOf(wc.getURL());
    if (origin) {
      this.#deps.store.setDomainPref(id, origin, { zoomFactor: next });
      this.#deps.onDomainPrefsChanged?.(id);
    }
    this.#deps.onPagePrefsChanged?.(id);
    this.#deps.onChange();
    return { factor: next };
  }

  getZoom(id: string, space: SpaceId): { factor: number } {
    const wc = this.#deps.getSpaceManager(id, space)?.peekActive()?.webContents;
    if (!wc || wc.isDestroyed()) return { factor: 1 };
    return { factor: Math.round((wc.getZoomFactor() || 1) * 100) / 100 };
  }

  applyOriginZoom(id: string, tab: Tab, url: string): void {
    const origin = originOf(url);
    const pref = origin ? this.#deps.store.domainPref(id, origin) : undefined;
    const wc = tab.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (pref && Math.abs(pref.zoomFactor - 1) > 0.001) {
      wc.setZoomFactor(pref.zoomFactor);
    }
    if (pref) {
      this.#deps.onDomainPrefsChanged?.(id);
    }
    const targetPreset = pref?.viewportPreset ?? this.#presets.get(`${id}:${tab.space}`) ?? this.#defaultViewport;
    const layout = computeSimulatedPageBounds(this.#deps.getContainerRect(id, tab.space), targetPreset);
    const tabs = this.#deps.getSpaceManager(id, tab.space);
    const controller = tabs?.controllerFor(tab.id);
    if (controller) {
      void controller.setViewportPreset(layout.preset, layout.scale).catch((err) => {
        console.warn('[page-ops] setViewportPreset on zoom failed:', err instanceof Error ? err.message : String(err));
      });
    }
    if (tabs && tabs.activeId === tab.id) {
      tabs.setViewport(layout.bounds);
      this.#deps.onGeometryChanged(id, tab.space);
      this.#deps.onPagePrefsChanged?.(id);
      this.#deps.onChange();
    }
  }

  async setViewportPreset(id: string, space: SpaceId, preset: ViewportPresetId): Promise<{ preset: ViewportPresetId }> {
    const tabs = this.#deps.getSpaceManager(id, space);
    const controller = tabs?.controller();
    const wc = tabs?.active()?.webContents;
    if (!tabs || !controller || !wc || wc.isDestroyed()) {
      throw Object.assign(new Error(`environment ${id} active tab is not ready`), { code: 'ENV_NOT_RUNNING' });
    }
    const layout = computeSimulatedPageBounds(this.#deps.getContainerRect(id, space), preset);
    await controller.setViewportPreset(layout.preset, layout.scale);
    this.#presets.set(`${id}:${space}`, preset);
    const origin = originOf(wc.getURL());
    if (origin) {
      this.#deps.store.setDomainPref(id, origin, { viewportPreset: preset === 'auto' ? null : preset });
      this.#deps.onDomainPrefsChanged?.(id);
    }
    tabs.setViewport(layout.bounds);
    this.#deps.onGeometryChanged(id, space);
    this.#deps.onPagePrefsChanged?.(id);
    this.#deps.onChange();
    return { preset };
  }

  clearEnvPresets(id: string): void {
    this.#presets.delete(`${id}:person`);
    this.#presets.delete(`${id}:agent`);
  }

  getViewportPreset(id: string, space: SpaceId): { preset: ViewportPresetId } {
    const tabs = this.#deps.getSpaceManager(id, space);
    const liveWc = tabs?.peekActive()?.webContents;
    const url = liveWc && !liveWc.isDestroyed() ? liveWc.getURL() : tabs?.activeState()?.url;
    const origin = url ? originOf(url) : undefined;
    if (origin) {
      const saved = this.#deps.store.domainPref(id, origin)?.viewportPreset;
      if (saved) return { preset: saved };
    }
    return { preset: this.#presets.get(`${id}:${space}`) ?? this.#defaultViewport };
  }

  downloads(id?: string): DownloadItemInfo[] {
    const listFn = this.#deps.platform?.listDownloads ?? defaultListDownloads;
    return listFn(id);
  }

  revealDownload(downloadId: string): void {
    const getPathFn = this.#deps.platform?.getDownloadPath ?? defaultGetDownloadPath;
    const target = getPathFn(downloadId);
    if (target) this.#deps.platform?.showItemInFolder?.(target);
  }

  printPage(id: string, space: SpaceId): void {
    const wc = this.#deps.getSpaceManager(id, space)?.active()?.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.print();
  }

  async savePageAs(id: string, space: SpaceId): Promise<{ saved: boolean; path?: string }> {
    const wc = this.#deps.getSpaceManager(id, space)?.active()?.webContents;
    const saveDialog = this.#deps.platform?.saveDialog;
    if (!wc || wc.isDestroyed() || !saveDialog) return { saved: false };
    const title = (wc.getTitle() || 'page').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 64);
    const result = await saveDialog({
      title: '将页面另存为',
      defaultPath: `${title}.html`,
      filters: [{ name: 'Webpage, Complete', extensions: ['html', 'htm'] }],
    });
    if (result.canceled || !result.filePath) return { saved: false };
    await wc.savePage(result.filePath, 'HTMLComplete');
    return { saved: true, path: result.filePath };
  }

  async handlePageContextMenu(
    id: string,
    space: SpaceId,
    tab: Tab,
    params: Electron.ContextMenuParams,
  ): Promise<PageContextMenuIntent> {
    const wc = tab.webContents;
    if (!wc || wc.isDestroyed()) return { kind: 'none' };
    const canNavigate = this.#deps.leases.canHumanNavigate(id, space);
    const history = wc.navigationHistory;
    const pageURL = params.pageURL || wc.getURL();
    const snapshot: PageContextSnapshot = {
      x: params.x,
      y: params.y,
      pageURL,
      linkURL: params.linkURL,
      srcURL: params.srcURL,
      mediaType: params.mediaType,
      selectionText: params.selectionText,
      isEditable: params.isEditable,
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
      canNavigate,
      editFlags: params.editFlags,
    };
    const items = buildPageContextMenu(snapshot);
    const popup = this.#deps.platform?.popupNativeMenu;
    if (!popup) return { kind: 'none' };
    const picked = await popup(items);
    if (!picked || wc.isDestroyed()) return { kind: 'none' };
    const intent = resolveContextMenuIntent(picked, {
      x: params.x,
      y: params.y,
      pageURL,
      linkURL: params.linkURL,
      srcURL: params.srcURL,
      canNavigate,
    });
    await this.dispatchContextMenuIntent(id, space, wc, intent);
    return intent;
  }

  async dispatchContextMenuIntent(
    id: string,
    space: SpaceId,
    wc: Pick<
      Electron.WebContents,
      'isDestroyed' | 'copyImageAt' | 'downloadURL' | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'
    >,
    intent: PageContextMenuIntent,
  ): Promise<void> {
    if (wc.isDestroyed()) return;
    switch (intent.kind) {
      case 'openTab':
        this.#deps.newTab(id, intent.url, { activate: true }, space);
        break;
      case 'copyText':
        this.#deps.platform?.writeClipboardText?.(intent.text);
        break;
      case 'copyImage':
        wc.copyImageAt(intent.x, intent.y);
        break;
      case 'downloadUrl':
        wc.downloadURL(intent.url);
        break;
      case 'edit':
        wc[intent.op]();
        break;
      case 'navigate':
        this.humanNavigate(id, intent.action, space);
        break;
      case 'saveAs':
        await this.savePageAs(id, space);
        break;
      case 'print':
        this.printPage(id, space);
        break;
      case 'inspect':
        this.#deps.inspectAt(id, space, intent.x, intent.y);
        break;
      case 'blocked':
        this.#deps.store.record(makeEvent('browser.blocked', `右键动作已拦截非法地址：${intent.error}`, 'system', id));
        break;
      case 'none':
        break;
    }
  }

  #requireTabs(id: string, space: SpaceId): PageOpsTabManagerLike {
    const tabs = this.#deps.getSpaceManager(id, space);
    if (!tabs) {
      throw Object.assign(new Error(`environment ${id} is not running`), { code: 'ENV_NOT_RUNNING' });
    }
    return tabs;
  }
}

function originOf(rawUrl: string): string | undefined {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}
