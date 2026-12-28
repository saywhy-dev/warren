import { Suspense, lazy, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { toast } from 'sonner';
import { useAppShortcuts } from '@/app/app-shortcuts';
import {
  computeShellBudget,
  deriveAppRoute,
  deriveAppTarget,
  deriveSplitState,
  SIDEBAR_WIDTH,
  useAppShellState,
  useNativeViewportSync,
} from '@/app/app-shell-state';
import { AppTitlebar } from '@/app/app-titlebar';
import { PluginSurfaceHost } from '@/app/plugin-surfaces';
import { PanelResizer } from '@/components/ui/panel-resizer';
import { SidebarProvider } from '@/components/ui/sidebar';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { DirtyHibernateDialog } from '@/features/environments/dirty-hibernate-dialog';
import { EnvironmentFleetWall, type FleetWallViewState } from '@/features/environments/environment-fleet-wall';
import { EnvironmentSidebar } from '@/features/environments/environment-sidebar';
import { EnvironmentStage } from '@/features/environments/environment-stage';
import { hostEnvApi } from '@/lib/host-bridge';
import { usePluginBadges } from '@/lib/plugin-badges';
import { cn } from '@/lib/utils';
import { environmentActions, useEnvironmentState } from '@/state/environment-store';
import {
  openEnvironments,
  openPluginPage,
  requestPluginInspector,
  setSettingsSection,
  toggleFleetWall,
  toggleSettings,
  useNavigationState,
  type SettingsSection,
} from '@/state/navigation-store';
import { pluginActions, usePluginState } from '@/state/plugin-store';
import { configureTelemetryTarget, telemetryActions, useTelemetryState } from '@/state/telemetry-store';
import type { NavigationAction, SpaceLayoutMode, TabRef } from '@shared/types';

const SettingsPage = lazy(() => import('@/features/settings/settings-page').then((m) => ({ default: m.SettingsPage })));

function deriveTelemetrySlice(
  telemetry: ReturnType<typeof useTelemetryState>,
  selected: string | undefined,
  running: boolean | undefined,
  activeSpaceId: ReturnType<typeof deriveAppTarget>['activeSpaceId'],
) {
  const isSelected = telemetry.envId === selected;
  const live = isSelected && running ? telemetry : undefined;
  return {
    liveTelemetry: live,
    nav: live?.space === activeSpaceId ? live.nav : undefined,
    snapshot: isSelected ? telemetry.snapshot : undefined,
    cookies: isSelected ? telemetry.cookies : undefined,
    cookiesLoading: isSelected && telemetry.cookiesLoading,
    cookiesError: isSelected ? telemetry.cookiesError : undefined,
  };
}

function reloadTabInApp(
  current: ReturnType<typeof useEnvironmentState>['environments'][number] | undefined,
  activeSpaceId: ReturnType<typeof deriveAppTarget>['activeSpaceId'],
  tabs: ReturnType<typeof deriveAppTarget>['tabs'],
  activeTabId: string | undefined,
  ref: TabRef | undefined,
  hard: boolean,
) {
  if (!current) return;
  const targetRef = ref ?? activeTabId;
  if (targetRef === undefined) {
    void environmentActions.navigate(current.id, activeSpaceId, { kind: hard ? 'hardReload' : 'reload' });
    return;
  }
  const targetTab = tabs.find((tab) => tab.id === targetRef || tab.shortRef === targetRef);
  const options: { hard?: boolean; expectedDocumentVersion?: number } = {
    ...(hard ? { hard: true } : {}),
    ...(targetTab?.documentVersion !== undefined ? { expectedDocumentVersion: targetTab.documentVersion } : {}),
  };
  void environmentActions.tabReload(
    current.id,
    activeSpaceId,
    targetRef,
    Object.keys(options).length > 0 ? options : undefined,
  );
}

export function App() {
  const {
    environments,
    groups,
    events,
    selected,
    ready: environmentsReady,
    error: environmentsError,
    pendingDirtyHibernate,
    activeDemoResult,
  } = useEnvironmentState();
  const { plugins, settings, registry, loadError: pluginLoadError } = usePluginState();
  const { route, settingsSection, requestedPage, inspectorOpen, inspectorTab, inspectorDock } = useNavigationState();
  const telemetry = useTelemetryState();
  const pluginBadges = usePluginBadges();

  const shell = useAppShellState(registry.commandBarActions, selected);
  const {
    sidebarWidth,
    setSidebarWidth,
    persistSidebarWidth,
    sidebarMode,
    setSidebarCompact,
    setAutoCompact,
    windowWidth,
  } = shell;

  const [rightInspectorWidth, setRightInspectorWidth] = useState(0);
  const [inspectorMaximized, setInspectorMaximized] = useState(false);
  const [dirtyDialogBusy, setDirtyDialogBusy] = useState(false);
  const [spaceLayoutMode, setSpaceLayoutMode] = useState<SpaceLayoutMode>('single');
  const [stageWidth, setStageWidth] = useState(0);
  const [devToolsDocked, setDevToolsDocked] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [fleetViewState, setFleetViewState] = useState<FleetWallViewState>({
    filter: 'all',
    query: '',
    inactiveExpanded: true,
    scrollTop: 0,
    focusedEnvId: null,
  });

  const stageRef = useRef<HTMLDivElement>(null);
  const personStageRef = useRef<HTMLDivElement>(null);
  const agentStageRef = useRef<HTMLDivElement>(null);
  const workbenchCardRef = useRef<HTMLDivElement>(null);
  const workbenchGridRef = useRef<HTMLDivElement>(null);
  const prevLayoutModeRef = useRef<SpaceLayoutMode>('single');
  const layoutSyncSeqRef = useRef(0);
  const layoutSyncPromiseRef = useRef<Promise<SpaceLayoutMode | undefined>>(Promise.resolve(undefined));
  const pendingSelectPromiseRef = useRef<Promise<void>>(Promise.resolve());
  const lastShortcutRef = useRef<{ name: 'toggleSplit' | 'fleetWall'; at: number } | undefined>(undefined);
  const canSplitRef = useRef(false);
  const openInspectorHandlerRef = useRef<((tab?: string, targetEnvId?: string) => void) | null>(null);
  const registerOpenInspector = useCallback((handler: ((tab?: string, targetEnvId?: string) => void) | null) => {
    openInspectorHandlerRef.current = handler;
  }, []);

  // 插件面被停用 / 卸载后就不该再算「当前视图」——派生出来，不用 effect 去清 state
  const { settingsOpen, fleetOpen, effectiveRoute, stageReplaced } = deriveAppRoute(
    route,
    requestedPage,
    registry.railPages,
  );
  const activePluginPage =
    route === 'pluginPage' && requestedPage
      ? registry.railPages.find(
          (page) => page.pluginId === requestedPage.pluginId && page.id === requestedPage.surfaceId,
        )
      : undefined;

  const { effectiveMaxSidebarWidth, clampedSidebarWidth, leftPanelPx, horizontalBudget, maxRightInspectorWidth } =
    computeShellBudget({
      stageReplaced,
      inspectorOpen,
      inspectorDock,
      inspectorMaximized,
      rightInspectorWidth,
      windowWidth,
      sidebarWidth,
      sidebarMode,
    });

  const current = environments.find((env) => env.id === selected);
  const runningKey = `${selected ?? ''}:${current?.status === 'running' ? 1 : 0}`;
  const [prevRunningKey, setPrevRunningKey] = useState(runningKey);
  if (prevRunningKey !== runningKey) {
    setPrevRunningKey(runningKey);
    if (current?.status !== 'running' && spaceLayoutMode === 'split') setSpaceLayoutMode('single');
  }

  const { canSplit, splitDisabledReason, effectiveLayoutMode } = deriveSplitState(
    current,
    stageWidth,
    devToolsDocked,
    spaceLayoutMode,
  );

  const target = deriveAppTarget(current, effectiveLayoutMode);
  const {
    running,
    rawActiveSpaceId,
    activeSpaceId,
    tabs,
    activeTabId,
    activeTabDocumentVersion,
    activePageKey,
    locked,
    canNavigate,
  } = target;

  useEffect(() => {
    canSplitRef.current = Boolean(canSplit && running);
  }, [canSplit, running]);

  const handleDevToolsDockedChange = useCallback((docked: boolean) => {
    setDevToolsDocked(docked);
    if (docked) setSpaceLayoutMode((prev) => (prev === 'split' ? 'single' : prev));
  }, []);

  const isDuplicateShortcut = useCallback((name: 'toggleSplit' | 'fleetWall') => {
    const now = Date.now();
    const prev = lastShortcutRef.current;
    if (prev && prev.name === name && now - prev.at < 80) return true;
    lastShortcutRef.current = { name, at: now };
    return false;
  }, []);

  const handleToggleSplit = useCallback(() => {
    if (effectiveRoute !== 'environments') openEnvironments();
    if (effectiveLayoutMode === 'split') {
      setSpaceLayoutMode('single');
      return;
    }
    if (!canSplit) {
      toast.info(splitDisabledReason);
      return;
    }
    setSpaceLayoutMode('split');
  }, [effectiveRoute, effectiveLayoutMode, canSplit, splitDisabledReason]);

  const handleToggleSplitShortcut = useCallback(() => {
    if (!isDuplicateShortcut('toggleSplit')) handleToggleSplit();
  }, [isDuplicateShortcut, handleToggleSplit]);

  const handleFleetShortcut = useCallback(() => {
    if (!isDuplicateShortcut('fleetWall')) toggleFleetWall();
  }, [isDuplicateShortcut]);

  const selectEnvFromView = useCallback(
    (id: string) => {
      if (!id || id === selected) return;
      pendingSelectPromiseRef.current = environmentActions.select(id).then(() => undefined);
    },
    [selected],
  );

  useAppShortcuts({
    selected,
    commandBarActions: registry.commandBarActions,
    activePluginPageVisible: Boolean(activePluginPage),
    fleetOpen,
    openCommandBar: shell.openCommandBar,
    toggleSidebar: shell.toggleSidebar,
    handleToggleSplitShortcut,
    handleFleetShortcut,
    selectEnvFromView,
    openInspectorHandlerRef,
  });

  /*
   * 主窗里的 DOM 模态（插件用 Dialog / AlertDialog）也走 portal 居中，同样会被原生视图盖住。
   * 侦测到打开就一起让开视图，否则弹窗「点了没反应」。
   */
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
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ['data-open'] });
    sync();
    return () => observer.disconnect();
  }, []);

  // 浮层关闭或主窗重新聚焦时，若原触发按钮已卸载导致焦点落到 body，安全回退到主工作区可见控件
  useEffect(() => {
    const restoreFocusIfLost = () => {
      if (
        document.querySelector('[data-slot="dialog-content"][data-open], [data-slot="alert-dialog-content"][data-open]')
      ) {
        return;
      }
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const preferred = document.querySelector<HTMLElement>('[data-slot="sidebar-create-env"]');
      const canFocus = (el: HTMLElement | null): el is HTMLElement =>
        Boolean(
          el && !el.closest('[inert], [hidden]') && !el.hasAttribute('disabled') && el.getClientRects().length > 0,
        );
      if (canFocus(preferred)) {
        preferred.focus({ preventScroll: true });
        return;
      }
      const candidates = document.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([aria-hidden="true"]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]',
      );
      for (const el of candidates) {
        if (canFocus(el)) {
          el.focus({ preventScroll: true });
          break;
        }
      }
    };
    const scheduleRestore = () => {
      queueMicrotask(restoreFocusIfLost);
    };
    const unsubOverlayClosed =
      typeof hostEnvApi.onOverlayClosed === 'function' ? hostEnvApi.onOverlayClosed(scheduleRestore) : () => {};
    window.addEventListener('focus', scheduleRestore);
    return () => {
      unsubOverlayClosed();
      window.removeEventListener('focus', scheduleRestore);
    };
  }, []);

  // 全屏设置 / 巡检墙 / 插件页 / 检查器最大化 / 模态浮层时，隐藏原生 WebContentsView 避免压盖 DOM
  const hideNativeView = stageReplaced || inspectorMaximized || modalOpen;

  useNativeViewportSync({
    workbenchGridRef,
    workbenchCardRef,
    stageRef,
    personStageRef,
    agentStageRef,
    hideNativeView,
    leftPanelPx,
    effectiveLayoutMode,
    running: Boolean(running),
    canSplitRef,
    prevLayoutModeRef,
    layoutSyncSeqRef,
    layoutSyncPromiseRef,
    pendingSelectPromiseRef,
    setSpaceLayoutMode,
    setStageWidth,
  });

  // 将观测焦点同步给 TelemetryStore：收起检查器时完全停掉 1.5s 轮询
  useEffect(() => {
    configureTelemetryTarget({
      envId: selected,
      running: Boolean(running),
      space: activeSpaceId,
      activeTabId,
      documentVersion: activeTabDocumentVersion,
      inspectorOpen: !stageReplaced && inspectorOpen,
      inspectorTab,
    });
  }, [
    selected,
    running,
    activeSpaceId,
    activeTabId,
    activeTabDocumentVersion,
    stageReplaced,
    inspectorOpen,
    inspectorTab,
  ]);

  const shellStyle: CSSProperties = {
    '--sidebar-width': `${leftPanelPx}px`,
    '--left-panel-width': `${leftPanelPx}px`,
    ...(settings.compactTopbar ? { '--shell-top-row-height': '34px', '--shell-address-row-height': '38px' } : {}),
  } as CSSProperties;
  const showReplacedCompactDragBar = stageReplaced && sidebarMode === 'compact' && hostEnvApi.platform === 'darwin';
  const { liveTelemetry, nav, snapshot, cookies, cookiesLoading, cookiesError } = deriveTelemetrySlice(
    telemetry,
    selected,
    running,
    activeSpaceId,
  );
  const navigate = (action: NavigationAction) => {
    if (current) void environmentActions.navigate(current.id, activeSpaceId, action);
  };
  const reloadTab = (ref: TabRef | undefined, hard: boolean) =>
    reloadTabInApp(current, activeSpaceId, tabs, activeTabId, ref, hard);

  return (
    <TooltipProvider>
      <SidebarProvider style={shellStyle} className="block h-svh min-h-0 w-full overflow-clip">
        <div
          ref={workbenchGridRef}
          data-slot="app-frame"
          data-sidebar-mode={sidebarMode}
          data-compact-topbar={settings.compactTopbar ? 'true' : 'false'}
          data-horizontal-budget-fits={horizontalBudget ? String(horizontalBudget.fitsWithoutOverflow) : undefined}
          className={cn(
            'grid h-full w-full min-w-0 overflow-clip bg-frame text-foreground select-none',
            'transition-[grid-template-columns] duration-[var(--panel-resize-duration)] ease-[var(--ease-panel)]',
          )}
          style={{ gridTemplateColumns: 'var(--left-panel-width) 8px minmax(0, 1fr)' }}
        >
          {/* 常驻外层左环境轨：浏览、插件页与设置全态可见可交互 */}
          <div
            id="warren-sidebar-pane"
            data-slot="sidebar-pane"
            data-mode={sidebarMode}
            className="h-full min-h-0 min-w-0 overflow-hidden bg-sidebar"
          >
            <EnvironmentSidebar
              environments={environments}
              groups={groups}
              selected={selected}
              ready={environmentsReady}
              loadError={environmentsError}
              onRetryLoad={() => void environmentActions.retryLoad()}
              activeRoute={effectiveRoute}
              railPages={registry.railPages}
              activePluginPage={activePluginPage}
              onSelect={(id) => {
                if (effectiveRoute !== 'environments') openEnvironments();
                selectEnvFromView(id);
              }}
              onStart={(id) => void environmentActions.start(id)}
              onStop={(id) => void environmentActions.stop(id)}
              onHibernate={(id) => void environmentActions.hibernate(id)}
              onTogglePin={(id, pinned, name) => void pluginActions.setEnvPinned(id, pinned, name)}
              onClearCache={(id) => void environmentActions.clearCache(id)}
              onRemove={(id) => void environmentActions.remove(id)}
              onTakeover={(id) => void environmentActions.takeover(id)}
              onRelease={(id) => void environmentActions.release(id)}
              onToggleFleetWall={handleFleetShortcut}
              onOpenPluginPage={(pluginId, surfaceId) => {
                if (
                  effectiveRoute === 'pluginPage' &&
                  activePluginPage?.pluginId === pluginId &&
                  activePluginPage?.id === surfaceId
                ) {
                  openEnvironments();
                  return;
                }
                openPluginPage(pluginId, surfaceId);
              }}
              onOpenSettings={(section) => toggleSettings(section)}
              onRenameGroup={(id, name) => void environmentActions.renameGroup(id, name)}
              onRemoveGroup={(id) => void environmentActions.removeGroup(id)}
              onToggleGroup={(id, collapsed) => void environmentActions.toggleGroup(id, collapsed)}
              onMoveToGroup={(id, groupId) => void environmentActions.moveToGroup(id, groupId)}
              pluginActions={registry.envActions}
              onRunPluginAction={(pluginId, command, envId) => void pluginActions.runAction(pluginId, command, envId)}
              pluginBadges={pluginBadges}
              compact={sidebarMode === 'compact'}
              searchFocusToken={shell.sidebarSearchFocusToken}
              onExpandFromCompact={shell.expandSidebarAndFocusSearch}
              onToggleCompact={shell.toggleSidebar}
            />
          </div>

          <PanelResizer
            label="调整环境侧栏宽度"
            controls="warren-sidebar-pane"
            direction="left"
            value={clampedSidebarWidth}
            defaultValue={SIDEBAR_WIDTH.default}
            min={SIDEBAR_WIDTH.min}
            max={effectiveMaxSidebarWidth}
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
              'flex h-full min-h-0 min-w-0 flex-col overflow-hidden pr-[var(--shell-frame-lip)] pb-[var(--shell-frame-lip)]',
              stageReplaced && !showReplacedCompactDragBar && 'pt-[var(--shell-frame-lip)]',
            )}
          >
            {showReplacedCompactDragBar && (
              <div className="flex h-[var(--shell-top-row-height)] w-full shrink-0 pl-[18px]">
                <div
                  aria-hidden="true"
                  data-slot="replaced-stage-dragbar"
                  className="h-full min-w-0 flex-1 select-none [app-region:drag] [-webkit-app-region:drag]"
                />
              </div>
            )}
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
                splitActive={effectiveLayoutMode === 'split'}
                canSplit={Boolean(canSplit)}
                splitDisabledReason={splitDisabledReason}
                onSpaceSelect={(id, space) => {
                  if (effectiveLayoutMode === 'split') {
                    const seq = ++layoutSyncSeqRef.current;
                    prevLayoutModeRef.current = 'single';
                    setSpaceLayoutMode('single');
                    layoutSyncPromiseRef.current = environmentActions
                      .selectSpace(id, space)
                      .then((ok): SpaceLayoutMode | undefined => {
                        if (!ok) {
                          if (seq === layoutSyncSeqRef.current && canSplitRef.current) {
                            prevLayoutModeRef.current = 'split';
                            setSpaceLayoutMode('split');
                            return 'split';
                          }
                          return undefined;
                        }
                        return 'single';
                      });
                    return;
                  }
                  void environmentActions.selectSpace(id, space);
                }}
                onToggleSplit={handleToggleSplit}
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
                fullAccessActive={(settings.accessMode ?? 'full-access') === 'full-access'}
                onOpenAccessSettings={() => setSettingsSection('agent')}
                onOpenCommandBar={shell.openCommandBar}
              />
            )}

            <div
              ref={workbenchCardRef}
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
                  onRefreshSnapshot={(id) =>
                    void telemetryActions.readSnapshot(id, activeSpaceId, {
                      tabId: activeTabId,
                      documentVersion: activeTabDocumentVersion,
                    })
                  }
                  cookies={cookies}
                  cookiesLoading={cookiesLoading}
                  cookiesError={cookiesError}
                  onReadCookies={(id) => void telemetryActions.readCookies(id)}
                  consoleEntries={liveTelemetry?.logs ?? []}
                  networkEntries={liveTelemetry?.requests ?? []}
                  netRules={liveTelemetry?.rules ?? []}
                  netHits={liveTelemetry?.hits ?? []}
                  onNetRuleToggle={(id, ruleId, enabled) => void telemetryActions.toggleNetRule(id, ruleId, enabled)}
                  stageRef={stageRef}
                  personStageRef={personStageRef}
                  agentStageRef={agentStageRef}
                  spaceLayoutMode={effectiveLayoutMode}
                  stageReplaced={stageReplaced}
                  ready={environmentsReady}
                  environmentCount={environments.length}
                  demoResult={activeDemoResult}
                  loadError={environmentsError}
                  onRetryLoad={() => void environmentActions.retryLoad()}
                  maxRightInspectorWidth={maxRightInspectorWidth}
                  onRightInspectorWidthChange={setRightInspectorWidth}
                  onInspectorMaximizedChange={setInspectorMaximized}
                  onDevToolsDockedChange={handleDevToolsDockedChange}
                  onExitSplit={() => setSpaceLayoutMode('single')}
                  onRegisterOpenInspector={registerOpenInspector}
                  onStart={(id) => void environmentActions.start(id)}
                  onStartAndNavigate={(id, space, url) => void environmentActions.startAndNavigate(id, space, url)}
                  onTabSelect={(id, space, ref) => void environmentActions.tabSelect(id, space, ref)}
                  onTabClose={(id, space, ref) => void environmentActions.tabClose(id, space, ref)}
                  onTabCreate={(id, space) => void environmentActions.tabCreate(id, space)}
                  onTabReopen={(id, space) => void environmentActions.tabReopen(id, space)}
                  onTakeover={(id, options) => {
                    void environmentActions.takeover(id, 'agent', options).then((ok) => {
                      if (ok && rawActiveSpaceId !== 'agent' && effectiveLayoutMode !== 'split') {
                        void environmentActions.selectSpace(id, 'agent');
                      }
                    });
                  }}
                  onRelease={(id) => void environmentActions.release(id)}
                  onFinishSession={(id) => void environmentActions.finishAgentSession(id)}
                  onApproveControl={(id) => void environmentActions.approveAgentControl(id)}
                  onRejectControl={(id) => void environmentActions.rejectAgentControl(id)}
                  onSelectSpace={(id, space) => void environmentActions.selectSpace(id, space)}
                  onCleanupDemo={(id) => void environmentActions.cleanupDemo(id)}
                  onDismissDemo={() => environmentActions.clearDemoBanner()}
                  isPinned={Boolean(current?.isPinned)}
                  onTogglePin={(id, pinned, name) => void pluginActions.setEnvPinned(id, pinned, name)}
                  nav={nav}
                  onNavigate={navigate}
                  pluginTabs={registry.inspectorTabs}
                  pluginPopovers={registry.popovers}
                  pluginStatusBadges={registry.statusBadges}
                  pluginRailPages={registry.railPages}
                />
              </div>

              {fleetOpen && (
                <div className="warren-page-enter absolute inset-0 z-20 flex min-h-0 flex-col bg-canvas">
                  <EnvironmentFleetWall
                    environments={environments}
                    selected={selected}
                    initialViewState={fleetViewState}
                    onViewStateChange={setFleetViewState}
                    onTogglePin={(id, pinned, name) => pluginActions.setEnvPinned(id, pinned, name)}
                    onOpenEnvironment={(id) => {
                      openEnvironments();
                      selectEnvFromView(id);
                    }}
                    onStart={(id) => void environmentActions.start(id)}
                    onHibernate={(id, options) => void environmentActions.hibernate(id, options)}
                    delegateDirtyConfirm
                    onTakeover={(id, options) => void environmentActions.takeover(id, 'agent', options)}
                    onViewAndTakeover={(id, options) => {
                      void environmentActions.takeover(id, 'agent', options).then(async (ok) => {
                        if (!ok) return;
                        selectEnvFromView(id);
                        await pendingSelectPromiseRef.current;
                        const targetEnv = environments.find((env) => env.id === id);
                        if (targetEnv?.activeSpaceId !== 'agent' && effectiveLayoutMode !== 'split') {
                          await environmentActions.selectSpace(id, 'agent');
                        }
                        openEnvironments();
                      });
                    }}
                    onRelease={(id) => void environmentActions.release(id)}
                    onApproveControl={(id) => void environmentActions.approveAgentControl(id)}
                    onRejectControl={(id) => void environmentActions.rejectAgentControl(id)}
                    onClose={openEnvironments}
                  />
                </div>
              )}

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
                      pluginLoadError={pluginLoadError}
                      plugins={plugins}
                      environments={environments}
                      activeEnvironmentId={selected}
                      activeSpace={activeSpaceId}
                      activeTabId={activeTabId}
                      activeDocumentVersion={activeTabDocumentVersion}
                      activePageKey={activePageKey}
                      layoutMode={effectiveLayoutMode}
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
                      tabId: activeTabId,
                      documentVersion: activeTabDocumentVersion,
                      pageKey: activePageKey,
                      layoutMode: effectiveLayoutMode,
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

      <DirtyHibernateDialog
        target={pendingDirtyHibernate ?? null}
        busy={dirtyDialogBusy}
        onCancel={() => environmentActions.dismissDirtyHibernate()}
        onPin={async (target) => {
          setDirtyDialogBusy(true);
          try {
            const ok = await pluginActions.setEnvPinned(target.envId, true, target.envName);
            if (ok) environmentActions.dismissDirtyHibernate();
          } finally {
            setDirtyDialogBusy(false);
          }
        }}
        onDiscardAndHibernate={async (target) => {
          setDirtyDialogBusy(true);
          try {
            await environmentActions.hibernate(target.envId, {
              discardUnsaved: true,
              confirmToken: target.confirmToken,
            });
          } finally {
            setDirtyDialogBusy(false);
          }
        }}
      />

      <Toaster position="top-center" offset={{ top: 6 }} />
    </TooltipProvider>
  );
}
