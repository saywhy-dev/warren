/**
 * 焦点仿真/归还、窗口显隐与 DevTools 停靠/分割协调器（零运行时 electron 依赖）。
 */
import type { BrowserWindow, WebContentsView } from 'electron';
import type { Tab } from '../tabs.ts';
import { DevToolsHost } from '../ui/devtools-host.ts';
import type { WindowLayerManager } from '../ui/layer-manager.ts';
import { shouldExitSplitForDevTools, shouldSwitchSpaceForDevTools } from '../ui/layer-order.ts';
import { placeWindowOnItsDisplay, shouldEmulateRenderFocus } from '../ui/window-visibility.ts';
import type { DevToolsDockMode, SpaceId, SpaceLayoutMode, ViewportRect } from '../../shared/types.ts';
import type { TabManagerLike } from './lease-coordinator.ts';
import { SPACE_IDS, type EnvironmentSpaces } from './lifecycle.ts';
import { parseSplitterInput } from './view-layout-engine.ts';

export interface ViewFocusDevToolsDeps {
  window: BrowserWindow;
  layers: WindowLayerManager;
  ipcMain?: Pick<Electron.IpcMain, 'on' | 'removeListener'>;
  getAllDisplays?: () => Array<{ bounds: ViewportRect; workArea: ViewportRect }>;
  createDockView: () => WebContentsView;
  createSplitterView?: () => WebContentsView;
  getSelected: () => string | undefined;
  getLayoutMode: () => SpaceLayoutMode;
  isSpaceSplit: (id?: string) => boolean;
  getSpacesFor: (id: string) => EnvironmentSpaces | undefined;
  getSpaceManager: (id: string, space?: SpaceId) => TabManagerLike | undefined;
  getActiveSpace: (id: string) => SpaceId;
  isAgentControlling: (id: string) => boolean;
  onAfterDevToolsChange: () => void;
  onLayoutChanged: () => void;
  onSizeCommitted: (mode: 'right' | 'bottom', size: number) => void;
  onPluginShortcutInput?: (event: Electron.Event, input: Electron.Input) => boolean;
  onExitSplit: () => void;
  onSelectEnv: (id: string, space: SpaceId) => void;
  onSelectSpace: (id: string, space: SpaceId) => void;
}

export class ViewFocusDevTools {
  #deps: ViewFocusDevToolsDeps;
  #devtools: DevToolsHost;
  #disposeWindowListeners: () => void;

  constructor(deps: ViewFocusDevToolsDeps) {
    this.#deps = deps;
    this.#devtools = new DevToolsHost(
      deps.layers,
      () => deps.onAfterDevToolsChange(),
      deps.createDockView,
      () => !deps.window.isDestroyed() && deps.window.isFocused(),
      {
        createSplitterView: deps.createSplitterView,
        // 页面槽位尺寸由 ViewCoordinator 结合模拟视口预设统一计算，禁止 DevToolsHost 直接覆盖 page bounds
        managePageBounds: false,
        onLayoutChanged: () => deps.onLayoutChanged(),
        onSizeCommitted: (mode, size) => deps.onSizeCommitted(mode, size),
        onBeforeInput: (event, input) => {
          deps.onPluginShortcutInput?.(event, input);
        },
      },
    );

    const onSplitterMessage = (event: Electron.IpcMainEvent, raw: unknown) => {
      const splitterWc = this.#devtools.splitterWebContents();
      if (!splitterWc || event.sender !== splitterWc) return;
      const parsed = parseSplitterInput(raw);
      if (parsed) this.#devtools.handleSplitterInput(parsed);
    };
    const onWindowBlur = () => {
      this.#devtools.cancelDrag();
    };
    const onWindowFocus = () => {
      this.clearDisplayedEmulatedFocus();
    };
    const onWindowHide = () => {
      this.syncHiddenFocus();
    };
    deps.ipcMain?.on('devtools:splitter', onSplitterMessage);
    deps.window.on?.('blur', onWindowBlur);
    deps.window.on?.('focus', onWindowFocus);
    deps.window.on?.('hide', onWindowHide);
    this.#disposeWindowListeners = () => {
      deps.ipcMain?.removeListener('devtools:splitter', onSplitterMessage);
      deps.window.removeListener?.('blur', onWindowBlur);
      deps.window.removeListener?.('focus', onWindowFocus);
      deps.window.removeListener?.('hide', onWindowHide);
    };
  }

  get host(): DevToolsHost {
    return this.#devtools;
  }

  closeEnvDevTools(spaces: EnvironmentSpaces): void {
    for (const space of SPACE_IDS) {
      for (const tab of spaces[space].list()) {
        this.#devtools.closeForTab(tab.id);
      }
    }
  }

  dispose(): void {
    this.#disposeWindowListeners();
    this.#devtools.destroyAll();
  }

  openDevTools(id: string, space: SpaceId, dock: DevToolsDockMode | undefined, reapply: () => void): void {
    const target = this.#prepareDevToolsTarget(id, space, '打开开发者工具', dock);
    if (!target) return;
    this.#devtools.openForTab(target.tab.id, target.wc, dock);
    reapply();
  }

  closeDevTools(id: string, space: SpaceId, reapply: () => void): void {
    const spaces = this.#deps.getSpacesFor(id);
    if (!spaces) return;
    const primaryTab = spaces[space]?.peekActive();
    if (primaryTab && (!this.#deps.isSpaceSplit(id) || this.#devtools.isOpen(primaryTab.id))) {
      this.#devtools.closeForTab(primaryTab.id);
      reapply();
      return;
    }
    if (this.#deps.isSpaceSplit(id)) {
      const otherSpace: SpaceId = space === 'agent' ? 'person' : 'agent';
      const otherTab = spaces[otherSpace]?.peekActive();
      if (otherTab && this.#devtools.isOpen(otherTab.id)) {
        this.#devtools.closeForTab(otherTab.id);
        reapply();
        return;
      }
    }
    if (primaryTab) {
      this.#devtools.closeForTab(primaryTab.id);
      reapply();
    }
  }

  inspectAt(id: string, space: SpaceId, x: number, y: number, reapply: () => void): void {
    const target = this.#prepareDevToolsTarget(id, space, '检查元素');
    if (!target) return;
    this.#devtools.inspectAt(target.tab.id, target.wc, x, y);
    reapply();
  }

  setDevToolsDock(dock: DevToolsDockMode, size: number | undefined, reapply: () => void): void {
    const selected = this.#deps.getSelected();
    if (this.#deps.getLayoutMode() === 'split' && dock !== 'detach' && selected) {
      this.#exitSplitToDockedSpace(selected);
    }
    this.#devtools.setDockConfig(dock, size);
    if (selected) reapply();
    if (typeof size === 'number' && Number.isFinite(size) && (dock === 'right' || dock === 'bottom')) {
      this.#deps.onSizeCommitted(dock, this.#devtools.dockSize);
    }
  }

  #exitSplitToDockedSpace(selected: string): void {
    const spaces = this.#deps.getSpacesFor(selected);
    if (!spaces) return;
    const splitTabs: Array<{ space: SpaceId; tabId: string }> = [];
    for (const s of SPACE_IDS) {
      const tabId = spaces[s].activeId;
      if (tabId) splitTabs.push({ space: s, tabId });
    }
    const activeId = this.#devtools.activeTabId;
    const openMatch =
      (activeId && this.#devtools.isOpen(activeId) ? splitTabs.find((item) => item.tabId === activeId) : undefined) ??
      splitTabs.find((item) => this.#devtools.isOpen(item.tabId));
    if (openMatch) {
      if (spaces.active !== openMatch.space) {
        spaces.active = openMatch.space;
      }
      this.#deps.onExitSplit();
    }
  }

  #prepareDevToolsTarget(
    id: string,
    space: SpaceId,
    busyVerb: string,
    dock?: DevToolsDockMode,
  ): { tab: Tab; wc: Electron.WebContents } | undefined {
    if (space === 'agent' && this.#deps.isAgentControlling(id)) {
      throw Object.assign(new Error(`ENV_BUSY: Agent 正在操作 ${id}，请先接管控制权再${busyVerb}`), {
        code: 'ENV_BUSY',
      });
    }
    const effectiveDock = dock ?? this.#devtools.state().dock;
    const tab = this.#deps.getSpaceManager(id, space)?.active();
    const wc = tab?.webContents;
    const hasValidTarget = Boolean(tab && wc && !wc.isDestroyed());
    if (!hasValidTarget || !tab || !wc) return undefined;
    if (
      shouldExitSplitForDevTools({ isSplit: this.#deps.getLayoutMode() === 'split', effectiveDock, hasValidTarget })
    ) {
      this.#deps.onExitSplit();
    }
    if (this.#deps.getSelected() !== id) this.#deps.onSelectEnv(id, space);
    else if (
      shouldSwitchSpaceForDevTools({
        isSplit: this.#deps.isSpaceSplit(id),
        effectiveDock,
        activeSpace: this.#deps.getActiveSpace(id),
        targetSpace: space,
      })
    ) {
      this.#deps.onSelectSpace(id, space);
    }
    return { tab, wc };
  }

  /**
   * 仅在窗口坐标完全脱离所有现存显示器（例如外接屏被物理拔掉）时，
   * 将窗口贴回距它最近的那块屏的工作区中央；窗口仍在任一显示器工作区内时保持原位不动。
   */
  ensureOnScreen(): void {
    const getDisplays = this.#deps.getAllDisplays;
    if (!getDisplays) return;
    const bounds = this.#deps.window.getBounds();
    const next = placeWindowOnItsDisplay(bounds, getDisplays());
    if (next.x === bounds.x && next.y === bounds.y && next.width === bounds.width && next.height === bounds.height) {
      return;
    }
    this.#deps.window.setBounds(next);
  }

  restoreDisplayedFocus(tabs: TabManagerLike | undefined, options?: { forceRealFocus?: boolean }): void {
    const liveTab = tabs?.peekActive ? tabs.peekActive() : tabs?.active();
    const wc = liveTab?.webContents;
    const ctrl = tabs?.peekController ? tabs.peekController() : tabs?.controller();
    const winVisible = !this.#deps.window.isDestroyed() && this.#deps.window.isVisible();
    const winFocused = !this.#deps.window.isDestroyed() && this.#deps.window.isFocused();
    if ((options?.forceRealFocus || (winVisible && winFocused)) && wc && !wc.isDestroyed()) {
      void ctrl?.clearEmulatedFocus().catch((err) => {
        console.warn('[view-coordinator] clearEmulatedFocus failed:', err instanceof Error ? err.message : String(err));
      });
      wc.focus();
      return;
    }
    void ctrl?.emulateFocus().catch((err) => {
      console.warn('[view-coordinator] emulateFocus failed:', err instanceof Error ? err.message : String(err));
    });
  }

  #shouldEmulateForTarget(id: string, space: SpaceId, mountedInHiddenHost: boolean): boolean {
    const splitActive = this.#deps.isSpaceSplit(id);
    const otherSpace: SpaceId = space === 'agent' ? 'person' : 'agent';
    const otherWc = splitActive ? this.#deps.getSpaceManager(id, otherSpace)?.peekActive?.()?.webContents : undefined;
    const oppositeFocused = Boolean(otherWc && !otherWc.isDestroyed() && otherWc.isFocused());
    // 双面同屏下 Agent 侧操作或对侧人工视图正在聚焦时一律走焦点仿真，绝不抢走左侧人工键盘焦点
    return (
      (splitActive && (space === 'agent' || oppositeFocused)) ||
      shouldEmulateRenderFocus({
        windowVisible: !this.#deps.window.isDestroyed() && this.#deps.window.isVisible(),
        windowFocused: !this.#deps.window.isDestroyed() && this.#deps.window.isFocused(),
        isSelected: id === this.#deps.getSelected(),
        isActiveSpace: space === this.#deps.getActiveSpace(id),
        mountedInHiddenHost,
      })
    );
  }

  async focusForInput(id: string, space: SpaceId = 'agent'): Promise<void> {
    const tabs = this.#deps.getSpaceManager(id, space);
    const controller = tabs?.controller();
    if (!controller || !tabs?.active()) return;
    if (!this.#shouldEmulateForTarget(id, space, Boolean(tabs.attachedBelow))) {
      void controller.clearEmulatedFocus().catch((err) => {
        console.warn('[view-coordinator] clearEmulatedFocus failed:', err instanceof Error ? err.message : String(err));
      });
      controller.webContents.focus();
      return;
    }
    await controller.emulateFocus().catch((err) => {
      console.warn('[view-coordinator] emulateFocus failed:', err instanceof Error ? err.message : String(err));
    });
  }

  /** 确保隐藏/失焦/后台视图的合成器与 rAF 保持唤醒以便截图；不抢前台且不夺取地址栏键盘焦点。 */
  async ensureRenderFocus(id: string, space: SpaceId = 'agent'): Promise<void> {
    const tabs = this.#deps.getSpaceManager(id, space);
    const controller = tabs?.controller();
    if (!controller || !tabs?.active()) return;
    if (!this.#shouldEmulateForTarget(id, space, Boolean(tabs.attachedBelow))) return;
    await controller.emulateFocus().catch((err) => {
      console.warn('[view-coordinator] emulateFocus failed:', err instanceof Error ? err.message : String(err));
    });
  }

  syncHiddenFocus(): void {
    const selected = this.#deps.getSelected();
    if (this.#deps.window.isDestroyed() || !selected) return;
    const targetSpaces: readonly SpaceId[] =
      this.#deps.getLayoutMode() === 'split' ? SPACE_IDS : [this.#deps.getActiveSpace(selected)];
    for (const space of targetSpaces) {
      const tabs = this.#deps.getSpaceManager(selected, space);
      const ctrl = tabs?.peekController ? tabs.peekController() : tabs?.controller();
      void ctrl?.emulateFocus().catch((err) => {
        console.warn('[view-coordinator] emulateFocus failed:', err instanceof Error ? err.message : String(err));
      });
    }
  }

  clearDisplayedEmulatedFocus(): void {
    const selected = this.#deps.getSelected();
    if (this.#deps.window.isDestroyed() || !selected) return;
    const targetSpace = this.#deps.getLayoutMode() === 'split' ? 'person' : this.#deps.getActiveSpace(selected);
    const tabs = this.#deps.getSpaceManager(selected, targetSpace);
    const ctrl = tabs?.peekController ? tabs.peekController() : tabs?.controller();
    void ctrl?.clearEmulatedFocus().catch((err) => {
      console.warn('[view-coordinator] clearEmulatedFocus failed:', err instanceof Error ? err.message : String(err));
    });
  }

  syncDisplayedVisibilityFocus(): void {
    const selected = this.#deps.getSelected();
    if (this.#deps.window.isDestroyed() || !selected) return;
    if (!this.#deps.window.isVisible()) this.syncHiddenFocus();
    else if (this.#deps.window.isFocused()) this.clearDisplayedEmulatedFocus();
  }
}
