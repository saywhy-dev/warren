import { useEffect, type RefObject } from 'react';
import { toast } from 'sonner';
import { hostEnvApi } from '@/lib/host-bridge';
import type { PluginCommandBarAction } from '@/lib/plugin-sdk-types';
import { isImeEvent } from '@/lib/utils';
import { openEnvironments, openSettings, setInspectorOpen, setInspectorTab } from '@/state/navigation-store';

interface UseAppShortcutsOptions {
  selected?: string;
  commandBarActions: PluginCommandBarAction[];
  activePluginPageVisible: boolean;
  fleetOpen: boolean;
  openCommandBar: () => void;
  toggleSidebar: () => void;
  handleToggleSplitShortcut: () => void;
  handleFleetShortcut: () => void;
  selectEnvFromView: (id: string) => void;
  openInspectorHandlerRef: RefObject<((tab?: string, targetEnvId?: string) => void) | null>;
}

/**
 * 全局快捷键与宿主事件监听 Hook：
 * - ⌘K 命令栏 / ⌘\ 双面同屏 / ⌘E 实时巡检墙 / ⌘B 侧栏折叠；
 * - 插件命令动作、内存速览 Popover 跳转、原生灵动岛打开检查器；
 * - 所有键盘快捷键均过 IME 组合态守卫与可编辑元素过滤。
 */
export function useAppShortcuts({
  selected,
  commandBarActions,
  activePluginPageVisible,
  fleetOpen,
  openCommandBar,
  toggleSidebar,
  handleToggleSplitShortcut,
  handleFleetShortcut,
  selectEnvFromView,
  openInspectorHandlerRef,
}: UseAppShortcutsOptions) {
  useEffect(() => {
    return hostEnvApi.onPluginShortcut((payload) => {
      if (payload.kind !== 'commandBarAction') return;
      if (payload.command) {
        void hostEnvApi.pluginRun(payload.pluginId, payload.command, selected).catch((error) => {
          toast.error('插件动作执行失败', { description: error instanceof Error ? error.message : String(error) });
        });
        return;
      }
      const action = commandBarActions.find(
        (item) => item.pluginId === payload.pluginId && item.id === payload.surfaceId,
      );
      void Promise.resolve(action?.onTrigger?.(selected)).catch((error) => {
        toast.error('插件动作执行失败', { description: error instanceof Error ? error.message : String(error) });
      });
    });
  }, [commandBarActions, selected]);

  // ⌘K 全局命令栏 / ⌘\ 双面同屏 / ⌘E 实时巡检墙
  useEffect(() => {
    return hostEnvApi.onBrowserShortcut((shortcut) => {
      if (shortcut === 'commandBar') openCommandBar();
      else if (shortcut === 'toggleSplit') handleToggleSplitShortcut();
      else if (shortcut === 'fleetWall') handleFleetShortcut();
    });
  }, [openCommandBar, handleToggleSplitShortcut, handleFleetShortcut]);

  // 响应侧栏内存速览 Popover 的「打开完整内存面板」动作
  useEffect(() => {
    return hostEnvApi.onPopoverAction((event) => {
      if (event.id === 'memory-quick' && event.action === 'openMemoryPanel') {
        openSettings('memory');
      }
    });
  }, []);

  // 响应原生 Agent 灵动岛「查看完整轨迹」：切回环境工作台并路由至统一检查器互斥打开逻辑
  useEffect(() => {
    return hostEnvApi.onOpenInspector((payload) => {
      if (payload.envId) selectEnvFromView(payload.envId);
      openEnvironments();
      const targetTab = payload.tab || 'events';
      if (openInspectorHandlerRef.current) {
        openInspectorHandlerRef.current(targetTab, payload.envId);
      } else {
        setInspectorTab(targetTab);
        setInspectorOpen(true);
      }
    });
  }, [selectEnvFromView, openInspectorHandlerRef]);

  // ⌘B / Ctrl+B 切换 expanded ↔ compact；⌘\ / Ctrl+\ 双面同屏兜底；⌘E / Ctrl+E 巡检墙兜底；插件全屏页/巡检墙按 Esc 返回环境工作台
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeEvent(event)) return;
      const target = event.target;
      const inEditable = Boolean(
        target instanceof Element &&
        target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="dialog"]'),
      );
      if (inEditable) return;
      const isDarwin = hostEnvApi.platform === 'darwin';
      const primaryMod = isDarwin ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (primaryMod && !event.shiftKey && !event.altKey) {
        const key = event.key.toLowerCase();
        if (key === 'b') {
          event.preventDefault();
          toggleSidebar();
          return;
        }
        if (key === '\\') {
          event.preventDefault();
          handleToggleSplitShortcut();
          return;
        }
        if (key === 'e') {
          event.preventDefault();
          handleFleetShortcut();
          return;
        }
      }
      if (event.key === 'Escape' && (activePluginPageVisible || fleetOpen)) {
        event.preventDefault();
        openEnvironments();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePluginPageVisible, fleetOpen, toggleSidebar, handleToggleSplitShortcut, handleFleetShortcut]);
}
