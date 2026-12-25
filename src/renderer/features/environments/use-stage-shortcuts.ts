import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { hostEnvApi } from '@/lib/host-bridge';
import { isImeEvent } from '@/lib/utils';
import type { PluginPopoverSurface } from '@/lib/plugin-sdk-types';
import type { BrowserShortcut, Environment, NavigationAction, SpaceId, TabRef, ViewportRect } from '@shared/types';
import { executeStagePageAction } from './stage-ipc-actions';
import type { StagePagePrefs } from './use-stage-sync-effects';

interface UseStageShortcutsOptions {
  stageReplaced: boolean;
  stageReplacedRef: RefObject<boolean>;
  current?: Environment;
  running: boolean;
  canNavigate: boolean;
  locked: boolean;
  activeSpaceId: SpaceId;
  activeTabId?: string;
  tabCount: number;
  pluginPopovers: PluginPopoverSurface[];
  toggleDevTools: () => void;
  toggleInspector: () => void;
  openPluginPopover: (
    pluginId: string,
    surfaceId: string,
    anchorRect?: ViewportRect,
    options?: { toggle?: boolean; width?: number; height?: number },
  ) => void;
  openFindPopover: () => void;
  setAddressFocusToken: Dispatch<SetStateAction<number>>;
  setPagePrefs: Dispatch<SetStateAction<StagePagePrefs | undefined>>;
  onTabCreate: (envId: string, space: SpaceId) => void;
  onTabClose: (envId: string, space: SpaceId, tabId: string) => void;
  onTabReopen: (envId: string, space: SpaceId) => void;
  onTabSelect: (envId: string, space: SpaceId, ref: TabRef) => void;
  onNavigate: (action: NavigationAction) => void;
  onStart: (envId: string) => void;
}

function dispatchRunningShortcut(shortcut: BrowserShortcut, ctx: UseStageShortcutsOptions) {
  const { current, activeSpaceId, activeTabId, locked, canNavigate, tabCount } = ctx;
  if (!current) return;
  if (shortcut === 'newTab') {
    if (!locked) ctx.onTabCreate(current.id, activeSpaceId);
    return;
  }
  if (shortcut === 'closeTab') {
    if (!locked && activeTabId) ctx.onTabClose(current.id, activeSpaceId, activeTabId);
    return;
  }
  if (shortcut === 'reopenTab') {
    if (!locked) ctx.onTabReopen(current.id, activeSpaceId);
    return;
  }
  if (shortcut === 'reload' || shortcut === 'hardReload') {
    if (canNavigate) ctx.onNavigate({ kind: shortcut });
    return;
  }
  if (shortcut === 'focusAddress') {
    ctx.setAddressFocusToken((token) => token + 1);
    return;
  }
  if (shortcut === 'find' || shortcut === 'findNext' || shortcut === 'findPrev') {
    ctx.openFindPopover();
    return;
  }
  if (shortcut === 'zoomIn' || shortcut === 'zoomOut' || shortcut === 'zoomReset') {
    executeStagePageAction(current.id, activeSpaceId, shortcut, (factor) =>
      ctx.setPagePrefs((prev) =>
        prev && prev.envId === current.id && prev.spaceId === activeSpaceId ? { ...prev, zoom: factor } : prev,
      ),
    );
    return;
  }
  if (shortcut === 'print' || shortcut === 'savePage') {
    executeStagePageAction(current.id, activeSpaceId, shortcut);
    return;
  }
  if (typeof shortcut === 'object' && 'selectTab' in shortcut) {
    if (!locked && shortcut.selectTab <= tabCount) ctx.onTabSelect(current.id, activeSpaceId, shortcut.selectTab);
  }
}

/**
 * 舞台快捷键监听 Hook：
 * - 在 `stageReplaced` 时严格阻断浏览器与插件快捷键；
 * - 未启动环境时按 Enter 快速拉起（受 `isImeEvent` 组合态守卫与交互元素排除保护）。
 */
export function useStageShortcuts(opts: UseStageShortcutsOptions) {
  const {
    stageReplaced,
    stageReplacedRef,
    current,
    running,
    canNavigate,
    locked,
    activeSpaceId,
    activeTabId,
    tabCount,
    pluginPopovers,
    toggleDevTools,
    toggleInspector,
    openPluginPopover,
    openFindPopover,
    setAddressFocusToken,
    setPagePrefs,
    onTabCreate,
    onTabClose,
    onTabReopen,
    onTabSelect,
    onNavigate,
    onStart,
  } = opts;

  useEffect(() => {
    return hostEnvApi.onPluginShortcut((payload) => {
      if (stageReplaced || stageReplacedRef.current) return;
      if (payload.kind !== 'popover') return;
      const target = pluginPopovers.find((pop) => pop.pluginId === payload.pluginId && pop.id === payload.surfaceId);
      if (target) openPluginPopover(target.pluginId, target.id, undefined, { toggle: true });
    });
  }, [pluginPopovers, openPluginPopover, stageReplaced, stageReplacedRef]);

  useEffect(() => {
    return hostEnvApi.onBrowserShortcut((shortcut) => {
      if (shortcut === 'commandBar' || shortcut === 'toggleSplit' || shortcut === 'fleetWall') return;
      if (stageReplaced || stageReplacedRef.current) return;
      if (shortcut === 'devtools') {
        if (canNavigate && current) toggleDevTools();
        return;
      }
      if (shortcut === 'inspector') {
        toggleInspector();
        return;
      }
      if (!current || !running) return;
      dispatchRunningShortcut(shortcut, {
        stageReplaced,
        stageReplacedRef,
        current,
        running,
        canNavigate,
        locked,
        activeSpaceId,
        activeTabId,
        tabCount,
        pluginPopovers,
        toggleDevTools,
        toggleInspector,
        openPluginPopover,
        openFindPopover,
        setAddressFocusToken,
        setPagePrefs,
        onTabCreate,
        onTabClose,
        onTabReopen,
        onTabSelect,
        onNavigate,
        onStart,
      });
    });
  }, [
    stageReplaced,
    stageReplacedRef,
    canNavigate,
    current,
    running,
    activeSpaceId,
    activeTabId,
    locked,
    tabCount,
    toggleDevTools,
    toggleInspector,
    pluginPopovers,
    openPluginPopover,
    openFindPopover,
    setAddressFocusToken,
    setPagePrefs,
    onTabCreate,
    onTabClose,
    onNavigate,
    onTabSelect,
    onTabReopen,
    onStart,
  ]);

  // 未启动环境时按 Enter 快速拉起（不在输入框/按钮/弹窗或 IME 组合态中时触发）
  useEffect(() => {
    if (!current || running || stageReplaced) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeEvent(event)) return;
      if (event.key !== 'Enter' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('input, textarea, select, button, a, [contenteditable="true"], [role="dialog"]')
      )
        return;
      event.preventDefault();
      onStart(current.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [current, running, stageReplaced, onStart]);
}
