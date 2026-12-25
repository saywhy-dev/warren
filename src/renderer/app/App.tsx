import { Suspense, lazy, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { AppTitlebar } from '@/app/app-titlebar';
import { PluginSurfaceHost } from '@/app/plugin-surfaces';
import { PanelResizer } from '@/components/ui/panel-resizer';
import { SidebarProvider } from '@/components/ui/sidebar';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentSidebar } from '@/features/environments/environment-sidebar';
import { EnvironmentStage } from '@/features/environments/environment-stage';
import { usePluginBadges } from '@/lib/plugin-badges';
import { cn } from '@/lib/utils';
import { environmentActions, useEnvironmentState } from '@/state/environment-store';
import {
  openEnvironments,
  openPluginPage,
  openSettings,
  requestPluginInspector,
  requestPluginPopover,
  setInspectorOpen,
  setInspectorTab,
  setSettingsSection,
  useNavigationState,
  type SettingsSection,
} from '@/state/navigation-store';
import { pluginActions, usePluginState } from '@/state/plugin-store';
import { configureTelemetryTarget, telemetryActions, useTelemetryState } from '@/state/telemetry-store';
import type { NavigationAction, SpaceId, TabRef } from '@shared/types';

const SettingsPage = lazy(() => import('@/features/settings/settings-page').then((m) => ({ default: m.SettingsPage })));

/**
 * 统一缎面外壳双态常驻左环境轨几何阶梯：
 * - expanded：默认 232px（可拖拽 176–360px，双击复位）
 * - compact：62px 紧凑图标轨道（拖拽越过 102px 迟滞吸附，拖出 112px 弹回展开）
 */
const SIDEBAR_WIDTH = {
  default: 232,
  min: 176,
  max: 360,
  compact: 62,
  collapseThreshold: 102,
  expandThreshold: 112,
  autoCompactViewport: 920,
} as const;

const SIDEBAR_WIDTH_KEY = 'warren.sidebar.width';
const SIDEBAR_COMPACT_KEY = 'warren.sidebar.compact';

type SidebarMode = 'expanded' | 'compact';

function readInitialSidebarWidth(): number {
  try {
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(saved) && saved >= SIDEBAR_WIDTH.min && saved <= SIDEBAR_WIDTH.max) {
      return Math.round(saved);
    }
  } catch {
    // 忽略存储读取异常
  }
  return SIDEBAR_WIDTH.default;
}

function readInitialSidebarCompact(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COMPACT_KEY) === '1';
  } catch {
    return false;
  }
}

export function App() {
  const { environments, groups, events, selected, ready: environmentsReady } = useEnvironmentState();
  const { plugins, settings, registry } = usePluginState();
  const { route, settingsSection, requestedPage, inspectorOpen, inspectorTab } = useNavigationState();
  const telemetry = useTelemetryState();
  const pluginBadges = usePluginBadges();

  const [sidebarWidth, setSidebarWidth] = useState<number>(readInitialSidebarWidth);
  const [sidebarCompactPref, setSidebarCompactPref] = useState<boolean>(readInitialSidebarCompact);
  const [autoCompact, setAutoCompact] = useState<boolean>(
    () =>
      typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth < SIDEBAR_WIDTH.autoCompactViewport,
  );
  const [sidebarSearchFocusToken, setSidebarSearchFocusToken] = useState(0);
  const [inspectorMaximized, setInspectorMaximized] = useState(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const workbenchGridRef = useRef<HTMLDivElement>(null);

  // 窄窗口自动降为 62px 紧凑图标轨道
  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth <= 0) return;
      setAutoCompact(window.innerWidth < SIDEBAR_WIDTH.autoCompactViewport);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const persistSidebarWidth = useCallback((nextWidth: number) => {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(nextWidth)));
    } catch {
      // 忽略存储写入异常
    }
  }, []);

  const setSidebarCompact = useCallback((nextCompact: boolean) => {
    setSidebarCompactPref(nextCompact);
    try {
      localStorage.setItem(SIDEBAR_COMPACT_KEY, nextCompact ? '1' : '0');
    } catch {
      // 忽略存储写入异常
    }
  }, []);

  const sidebarMode: SidebarMode = sidebarCompactPref || autoCompact ? 'compact' : 'expanded';
  const leftPanelPx = sidebarMode === 'compact' ? SIDEBAR_WIDTH.compact : sidebarWidth;

  // 插件面被停用 / 卸载后就不该再算「当前视图」——派生出来，不用 effect 去清 state
  const activePluginPage =
    route === 'pluginPage' && requestedPage
      ? registry.railPages.find(
          (page) => page.pluginId === requestedPage.pluginId && page.id === requestedPage.surfaceId,
        )
      : undefined;

  const settingsOpen = route === 'settings';
  const effectiveRoute = settingsOpen ? 'settings' : activePluginPage ? 'pluginPage' : 'environments';
  const stageReplaced = effectiveRoute !== 'environments';

  const current = environments.find((env) => env.id === selected);
  const running = current?.status === 'running';
  const activeSpaceId: SpaceId = current?.activeSpaceId ?? 'person';
  const activeSpace = (current?.spaces ?? []).find((space) => space.id === activeSpaceId);
  const tabs = activeSpace?.tabs ?? current?.tabs ?? [];
  const activeTabId = activeSpace?.activeTabId ?? current?.activeTabId;
  const locked =
    activeSpaceId === 'agent' &&
    (activeSpace?.owner === 'agent' || Boolean(activeSpace?.agentSession?.active ?? current?.agentSession?.active));
  const canNavigate = Boolean(running) && !locked;

  const openCommandBar = useCallback(() => {
    void window.envApi
      .openOverlay<{
        command?: string;
        section?: SettingsSection;
        pluginId?: string;
        surfaceId?: string;
      } | null>({ kind: 'command-bar' })
      .then((result) => {
        if (result?.command === 'openSettings') {
          openSettings(result.section);
        } else if (result?.command === 'openPluginPage' && result.pluginId && result.surfaceId) {
          openPluginPage(result.pluginId, result.surfaceId);
        } else if (result?.command === 'openPluginPopover' && result.pluginId && result.surfaceId) {
          openEnvironments();
          requestPluginPopover(result.pluginId, result.surfaceId);
        } else if (result?.command === 'openPluginInspectorTab' && result.pluginId && result.surfaceId) {
          openEnvironments();
          requestPluginInspector(result.pluginId, result.surfaceId);
        }
      });
  }, []);

  // ⌘B 与按钮统一在 expanded (232px) ↔ compact (62px) 之间切换，永不丢失环境入口
  const toggleSidebar = useCallback(() => {
    if (sidebarMode === 'compact') {
      setAutoCompact(false);
      setSidebarCompact(false);
      return;
    }
    setSidebarCompact(true);
  }, [sidebarMode, setSidebarCompact]);

  const expandSidebarAndFocusSearch = useCallback(() => {
    setAutoCompact(false);
    setSidebarCompact(false);
    setSidebarSearchFocusToken((token) => token + 1);
  }, [setSidebarCompact]);

  // ⌘K 全局命令栏（走 OverlayHost 独立透明层，不挡也不藏底层网页）
  useEffect(() => {
    return window.envApi.onBrowserShortcut((shortcut) => {
      if (shortcut === 'commandBar') openCommandBar();
    });
  }, [openCommandBar]);

  // 响应侧栏内存速览 Popover 的「打开完整内存面板」动作
  useEffect(() => {
    return window.envApi.onPopoverAction((event) => {
      if (event.id === 'memory-quick' && event.action === 'openMemoryPanel') {
        openSettings('memory');
      }
    });
  }, []);

  // 响应原生 Agent 灵动岛「查看完整轨迹」：切回环境工作台并打开底部检查器至对应 Tab
  useEffect(() => {
    return window.envApi.onOpenInspector((payload) => {
      if (payload.envId && payload.envId !== selected) {
        void environmentActions.select(payload.envId);
      }
      openEnvironments();
      setInspectorTab(payload.tab || 'events');
      setInspectorOpen(true);
    });
  }, [selected]);

  // ⌘B 切换 expanded ↔ compact；插件全屏页按 Esc 返回环境工作台
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if (event.key === 'Escape' && activePluginPage) {
        const target = event.target as HTMLElement | null;
        if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
        event.preventDefault();
        openEnvironments();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePluginPage, toggleSidebar]);

  /*
   * 主窗里的 DOM 模态（插件用 Dialog / AlertDialog）也走 portal 居中，同样会被原生视图盖住。
   * 侦测到打开就一起让开视图，否则弹窗「点了没反应」。
   */
  const [modalOpen, setModalOpen] = useState(false);
  useEffect(() => {
    const sync = () =>
      setModalOpen(
        Boolean(
          document.querySelector(
            '[data-slot="dialog-content"][data-open], [data-slot="alert-dialog-content"][data-open]',
          ),
        ),
      );
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ['data-open'],
    });
    sync();
    return () => observer.disconnect();
  }, []);

  // 全屏设置 / 插件页 / 检查器最大化 / 模态浮层时，隐藏原生 WebContentsView 避免压盖 DOM
  const hideNativeView = stageReplaced || inspectorMaximized || modalOpen;
  useEffect(() => {
    void window.envApi.setViewVisible(!hideNativeView);
  }, [hideNativeView]);

  /*
   * WebContentsView 是原生视图，不遵守 DOM 布局；把占位区的实际矩形实时报给主进程。
   * 侧栏 240ms 平滑过渡期间也通过 ResizeObserver + transitionend 追踪终点，确保坐标零漂移。
   */
  useEffect(() => {
    const node = stageRef.current;
    const grid = workbenchGridRef.current;
    if (!node) return;
    const report = () => {
      if (hideNativeView) return;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      void window.envApi.setViewport({
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    };
    report();
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      report();
      raf2 = window.requestAnimationFrame(report);
    });
    const observer = new ResizeObserver(report);
    observer.observe(node);
    const onTransitionEnd = () => report();
    grid?.addEventListener('transitionend', onTransitionEnd);
    window.addEventListener('resize', report);
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
      observer.disconnect();
      grid?.removeEventListener('transitionend', onTransitionEnd);
      window.removeEventListener('resize', report);
    };
  }, [hideNativeView, leftPanelPx]);

  // 将观测焦点同步给 TelemetryStore：收起检查器时完全停掉 1.5s 轮询
  useEffect(() => {
    configureTelemetryTarget({
      envId: selected,
      running: Boolean(running),
      space: activeSpaceId,
      activeTabId,
      inspectorOpen: !stageReplaced && inspectorOpen,
      inspectorTab,
    });
  }, [selected, running, activeSpaceId, activeTabId, stageReplaced, inspectorOpen, inspectorTab]);

  const liveTelemetry = telemetry.envId === selected && running ? telemetry : undefined;
  const consoleEntries = liveTelemetry?.logs ?? [];
  const networkEntries = liveTelemetry?.requests ?? [];
  const netRules = liveTelemetry?.rules ?? [];
  const netHits = liveTelemetry?.hits ?? [];
  const nav = liveTelemetry?.space === activeSpaceId ? liveTelemetry?.nav : undefined;
  const snapshot = telemetry.envId === selected ? telemetry.snapshot : undefined;
  const cookies = telemetry.envId === selected ? telemetry.cookies : undefined;

  const navigate = (action: NavigationAction) => {
    if (!current) return;
    void environmentActions.navigate(current.id, current.activeSpaceId ?? 'person', action);
  };

  /** 对右键菜单指定的标签执行刷新：若目标不是当前激活标签，先切换过去再刷新，避免误刷前景页。 */
  const reloadTab = (ref: TabRef | undefined, hard: boolean) => {
    if (!current) return;
    const space = current.activeSpaceId ?? 'person';
    const action: NavigationAction = { kind: hard ? 'hardReload' : 'reload' };
    if (ref !== undefined && ref !== activeTabId) {
      void environmentActions.tabSelect(current.id, space, ref).then(() => {
        void environmentActions.navigate(current.id, space, action);
      });
      return;
    }
    void environmentActions.navigate(current.id, space, action);
  };

  const shellStyle: CSSProperties = {
    '--sidebar-width': `${leftPanelPx}px`,
    '--left-panel-width': `${leftPanelPx}px`,
    ...(settings.compactTopbar
      ? {
          '--shell-top-row-height': '34px',
          '--shell-address-row-height': '38px',
        }
      : {}),
  } as CSSProperties;

  const replacedTopPaddingClass =
    sidebarMode === 'compact' && window.envApi.platform === 'darwin'
      ? 'pt-[var(--shell-top-row-height)]'
      : 'pt-[var(--shell-frame-lip)]';

  return (
    <TooltipProvider>
      <SidebarProvider style={shellStyle} className="block h-svh min-h-0 w-full overflow-clip">
        <div
          ref={workbenchGridRef}
          data-slot="app-frame"
          data-sidebar-mode={sidebarMode}
          data-compact-topbar={settings.compactTopbar ? 'true' : 'false'}
          className={cn(
            'grid h-full w-full min-w-0 overflow-clip bg-frame pr-[var(--shell-frame-lip)] pb-[var(--shell-frame-lip)] text-foreground select-none',
            'transition-[grid-template-columns] duration-[var(--panel-resize-duration)] ease-[var(--ease-panel)]',
          )}
          style={{
            gridTemplateColumns: 'var(--left-panel-width) 0px minmax(0, 1fr)',
          }}
        >
          {/* 常驻外层左环境轨：浏览、插件页与设置全态可见可交互 */}
          <div
            id="warren-sidebar-pane"
            data-slot="sidebar-pane"
            data-mode={sidebarMode}
            className="h-full min-h-0 min-w-0 overflow-hidden bg-sidebar pr-[var(--shell-frame-lip)]"
          >
            <EnvironmentSidebar
              environments={environments}
              groups={groups}
              selected={selected}
              ready={environmentsReady}
              activeRoute={effectiveRoute}
              railPages={registry.railPages}
              activePluginPage={activePluginPage}
              onSelect={(id) => {
                if (effectiveRoute !== 'environments') openEnvironments();
                void environmentActions.select(id);
              }}
              onStart={(id) => void environmentActions.start(id)}
              onStop={(id) => void environmentActions.stop(id)}
              onHibernate={(id) => void environmentActions.hibernate(id)}
              onClearCache={(id) => void environmentActions.clearCache(id)}
              onRemove={(id) => void environmentActions.remove(id)}
              onTakeover={(id) => void environmentActions.takeover(id)}
              onRelease={(id) => void environmentActions.release(id)}
              onOpenCommandBar={openCommandBar}
              onOpenPluginPage={(pluginId, surfaceId) => openPluginPage(pluginId, surfaceId)}
              onOpenSettings={(section) => openSettings(section)}
              onRenameGroup={(id, name) => void environmentActions.renameGroup(id, name)}
              onRemoveGroup={(id) => void environmentActions.removeGroup(id)}
              onToggleGroup={(id, collapsed) => void environmentActions.toggleGroup(id, collapsed)}
              onMoveToGroup={(id, groupId) => void environmentActions.moveToGroup(id, groupId)}
              pluginActions={registry.envActions}
              onRunPluginAction={(pluginId, command, envId) => void pluginActions.runAction(pluginId, command, envId)}
              pluginBadges={pluginBadges}
              compact={sidebarMode === 'compact'}
              searchFocusToken={sidebarSearchFocusToken}
              onExpandFromCompact={expandSidebarAndFocusSearch}
              onToggleCompact={toggleSidebar}
            />
          </div>

          <PanelResizer
            label="调整环境侧栏宽度"
            controls="warren-sidebar-pane"
            direction="left"
            value={sidebarWidth}
            defaultValue={SIDEBAR_WIDTH.default}
            min={SIDEBAR_WIDTH.min}
            max={SIDEBAR_WIDTH.max}
            onResize={setSidebarWidth}
            onResizeEnd={persistSidebarWidth}
            onReset={() => {
              setAutoCompact(false);
              setSidebarCompact(false);
              setSidebarWidth(SIDEBAR_WIDTH.default);
              persistSidebarWidth(SIDEBAR_WIDTH.default);
            }}
            snap={{
              compactValue: SIDEBAR_WIDTH.compact,
              compact: sidebarMode === 'compact',
              collapseThreshold: SIDEBAR_WIDTH.collapseThreshold,
              expandThreshold: SIDEBAR_WIDTH.expandThreshold,
              onCompactChange: (nextCompact) => {
                if (!nextCompact) setAutoCompact(false);
                setSidebarCompact(nextCompact);
              },
            }}
          />

          {/* 右侧独立舞台列：浏览态为融合真 Tab 顶栏 + 圆角浏览卡片；全屏页只替换卡片内容 */}
          <div
            data-slot="stage-column"
            className={cn(
              'flex h-full min-h-0 min-w-0 flex-col overflow-hidden',
              stageReplaced && replacedTopPaddingClass,
            )}
          >
            {!stageReplaced && (
              <AppTitlebar
                environment={current}
                activeSpaceId={activeSpaceId}
                tabs={tabs}
                activeTabId={activeTabId}
                running={Boolean(running)}
                locked={locked}
                canNavigate={canNavigate}
                sidebarCompact={sidebarMode === 'compact'}
                onSpaceSelect={(id, space) => void environmentActions.selectSpace(id, space)}
                onTabSelect={(id, space, ref) => void environmentActions.tabSelect(id, space, ref)}
                onTabClose={(id, space, ref) => void environmentActions.tabClose(id, space, ref)}
                onTabCreate={(id, space) => void environmentActions.tabCreate(id, space)}
                onTabReload={(ref) => reloadTab(ref, false)}
                onTabHardReload={(ref) => reloadTab(ref, true)}
                onTabCloseOthers={(id, space, ref) => void environmentActions.tabCloseOthers(id, space, ref)}
                onTabCloseRight={(id, space, ref) => void environmentActions.tabCloseRight(id, space, ref)}
                onTabReorder={(id, space, from, to) => void environmentActions.tabReorder(id, space, from, to)}
                onTabToggleMute={(id, space, ref, muted) => void environmentActions.tabMute(id, space, ref, muted)}
                onTabSleep={(id, space, ref) => void environmentActions.tabSleep(id, space, ref)}
              />
            )}

            <div
              data-slot="workbench-card"
              className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--shell-card-radius)] border border-border bg-canvas"
            >
              <div
                className={cn(
                  'flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                  stageReplaced && 'invisible pointer-events-none',
                )}
                inert={stageReplaced}
              >
                <EnvironmentStage
                  current={current}
                  events={events}
                  snapshot={snapshot}
                  snapshotLoading={telemetry.snapshotLoading}
                  onRefreshSnapshot={(id) => void telemetryActions.readSnapshot(id, activeSpaceId)}
                  cookies={cookies}
                  onReadCookies={(id) => void telemetryActions.readCookies(id)}
                  consoleEntries={consoleEntries}
                  networkEntries={networkEntries}
                  netRules={netRules}
                  netHits={netHits}
                  onNetRuleToggle={(id, ruleId, enabled) => void telemetryActions.toggleNetRule(id, ruleId, enabled)}
                  stageRef={stageRef}
                  stageReplaced={stageReplaced}
                  onInspectorMaximizedChange={setInspectorMaximized}
                  onStart={(id) => void environmentActions.start(id)}
                  onStartAndNavigate={(id, space, url) => void environmentActions.startAndNavigate(id, space, url)}
                  onTabSelect={(id, space, ref) => void environmentActions.tabSelect(id, space, ref)}
                  onTabClose={(id, space, ref) => void environmentActions.tabClose(id, space, ref)}
                  onTabCreate={(id, space) => void environmentActions.tabCreate(id, space)}
                  onTabReopen={(id, space) => void environmentActions.tabReopen(id, space)}
                  onRelease={(id) => void environmentActions.release(id)}
                  nav={nav}
                  onNavigate={navigate}
                  pluginTabs={registry.inspectorTabs}
                  pluginPopovers={registry.popovers}
                  pluginStatusBadges={registry.statusBadges}
                  pluginRailPages={registry.railPages}
                />
              </div>

              {settingsOpen && (
                <div className="warren-page-enter absolute inset-0 z-20 flex min-h-0 flex-col bg-canvas">
                  <Suspense fallback={null}>
                    <SettingsPage
                      section={settingsSection}
                      onSectionChange={(next) => setSettingsSection(next as SettingsSection)}
                      onChanged={() => void pluginActions.refreshAll()}
                      onClose={openEnvironments}
                      pluginSections={registry.settingsSections}
                      pluginErrors={registry.errors}
                      plugins={plugins}
                      environments={environments}
                    />
                  </Suspense>
                </div>
              )}

              {!settingsOpen && activePluginPage && (
                <div className="warren-page-enter absolute inset-0 z-20 h-full overflow-auto bg-canvas">
                  <PluginSurfaceHost
                    pluginId={activePluginPage.pluginId}
                    title={activePluginPage.title}
                    Component={activePluginPage.component}
                    props={{
                      pluginId: activePluginPage.pluginId,
                      environmentId: selected,
                      space: activeSpaceId,
                      url: nav?.url || current?.currentUrl || '',
                      openPluginPage: (surfaceId) =>
                        openPluginPage(activePluginPage.pluginId, surfaceId ?? activePluginPage.id),
                      openInspectorTab: (surfaceId) => {
                        const targetId =
                          surfaceId ?? registry.inspectorTabs.find((t) => t.pluginId === activePluginPage.pluginId)?.id;
                        if (!targetId) return;
                        openEnvironments();
                        requestPluginInspector(activePluginPage.pluginId, targetId);
                      },
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </SidebarProvider>

      <Toaster position="top-center" offset={{ top: 6 }} />
    </TooltipProvider>
  );
}
