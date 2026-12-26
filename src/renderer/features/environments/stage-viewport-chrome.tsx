import type { RefObject } from 'react';
import { PanelResizer } from '@/components/ui/panel-resizer';
import { cn } from '@/lib/utils';
import { openPluginPage, setInspectorTab, type InspectorDockMode } from '@/state/navigation-store';
import type { OnboardingDemoResult } from '@/state/environment-store';
import { isDockedDevToolsMode, type DockedDevToolsMode } from '@shared/devtools-layout';
import type { SimulatedPageLayout } from '@shared/viewport-presets';
import type {
  ConsoleEntry,
  CookieSummary,
  DevToolsDockMode,
  Environment,
  EventRecord,
  NetHit,
  NetRule,
  NetworkEntry,
  PageKey,
  SpaceId,
  SpaceLayoutMode,
  VersionedSnapshotResult,
  ViewportRect,
} from '@shared/types';
import type { PluginInspectorTab } from '@/lib/plugin-sdk-types';
import { DevToolsResizeHandle } from './devtools-resize-handle';
import { EnvironmentInspector } from './environment-inspector';
import { InspectorResizeHandle } from './inspector-resize-handle';
import { SplitStagePane } from './split-stage-pane';
import { SimulatedViewportBackdrop, StageEmptyPlaceholder, TargetUrlPreviewPill } from './stage-overlays';
import { INSPECTOR_HEIGHT, INSPECTOR_WIDTH } from './use-stage-layout';

interface StageViewportChromeProps {
  stageContainerRef: RefObject<HTMLDivElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  personStageRef?: RefObject<HTMLDivElement | null>;
  agentStageRef?: RefObject<HTMLDivElement | null>;
  current?: Environment;
  running: boolean;
  locked: boolean;
  splitActive: boolean;
  tabCount: number;
  activeSpaceId: SpaceId;
  activeTabId?: string;
  activeTabDocumentVersion?: number;
  activePageKey?: PageKey;
  spaceLayoutMode: SpaceLayoutMode;
  currentUrl: string;
  isPinned?: boolean;
  effectiveReady: boolean;
  effectiveEnvCount: number;
  effectiveDemoResult?: OnboardingDemoResult;
  effectiveLoadError?: string;
  devToolsDocked: boolean;
  devToolsDock: DevToolsDockMode;
  effectiveDevToolsSize: number;
  devToolsGap?: ViewportRect;
  stageViewport: ViewportRect;
  splitPageRect: ViewportRect;
  simLayout?: SimulatedPageLayout;
  showTargetUrl: boolean;
  hoverUrl: string;
  inspectorOpen: boolean;
  inspectorDock: InspectorDockMode;
  inspectorMaximized: boolean;
  isBottomDock: boolean;
  activeInspectorTab: string;
  effectiveInspectorWidth: number;
  effectiveInspectorHeight: number;
  rightInspectorBudgetMax: number;
  bottomOverflow?: boolean;
  events: EventRecord[];
  snapshot?: VersionedSnapshotResult | null;
  snapshotLoading: boolean;
  activeSnapshotError?: string;
  consoleEntries: ConsoleEntry[];
  networkEntries: NetworkEntry[];
  netRules: NetRule[];
  netHits: NetHit[];
  cookies?: CookieSummary[];
  cookiesLoading?: boolean;
  cookiesError?: string;
  pluginTabs: PluginInspectorTab[];
  onRetryLoad: () => void;
  onStart: (envId: string) => void;
  onTabCreate: (envId: string, space: SpaceId) => void;
  onTogglePin?: (envId: string, pinned: boolean, name?: string) => void;
  onTakeover?: (envId: string, options?: { expectedKey?: Partial<PageKey> }) => void;
  onRelease?: (envId: string) => void;
  onFinishSession?: (envId: string) => void;
  onApproveControl?: (envId: string) => void;
  onRejectControl?: (envId: string) => void;
  onResetViewportPreset: () => void;
  onResizeDevTools: (dock: DockedDevToolsMode, nextSize: number) => void;
  onResetDevToolsSize: (dock: DockedDevToolsMode) => void;
  onInspectorWidthChange: (next: number) => void;
  onInspectorWidthCommit: (next: number) => void;
  onInspectorHeightChange: (next: number) => void;
  onInspectorHeightCommit: (next: number) => void;
  computeMaxBottomInspectorHeight: (containerHeight: number) => number;
  onNetRuleToggle: (envId: string, ruleId: string, enabled: boolean) => void;
  onRefreshSnapshot: (envId: string) => void;
  onReadCookies: (envId: string) => void;
  onInspectorDockChange: (dock: InspectorDockMode) => void;
  onToggleInspectorMaximize: () => void;
  onCloseInspector: () => void;
}

export function StageViewportChrome(p: StageViewportChromeProps) {
  const showFramedStage = p.splitActive || (p.running && p.tabCount > 0) || p.devToolsDocked;

  return (
    <div
      ref={p.stageContainerRef}
      data-slot="stage-container"
      data-inspector-dock={p.inspectorDock}
      data-bottom-budget-overflow={p.bottomOverflow !== undefined ? String(p.bottomOverflow) : undefined}
      className={cn(
        'relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-canvas',
        p.isBottomDock ? 'flex-col' : 'flex-row',
      )}
    >
      <div
        className={cn(
          'min-w-0 flex-1',
          showFramedStage && 'px-1.5 pt-0 pb-1.5',
          p.isBottomDock ? 'min-h-[160px]' : 'h-full min-h-0',
          p.inspectorOpen && p.inspectorMaximized && 'hidden',
        )}
      >
        {p.splitActive && p.current ? (
          <SplitStagePane
            current={p.current}
            personStageRef={p.personStageRef}
            agentStageRef={p.agentStageRef}
            onStart={p.onStart}
            onTabCreate={p.onTabCreate}
            onTakeover={p.onTakeover}
            onRelease={p.onRelease}
            onFinishSession={p.onFinishSession}
            onApproveControl={p.onApproveControl}
            onRejectControl={p.onRejectControl}
          />
        ) : (
          <div
            ref={p.stageRef}
            data-slot="stage-placeholder"
            className={cn(
              'relative h-full overflow-hidden bg-canvas',
              showFramedStage && 'rounded-[var(--shell-stage-radius)]',
            )}
          >
            {(!p.running || p.tabCount === 0) && (
              <StageEmptyPlaceholder
                current={p.current}
                running={p.running}
                locked={p.locked}
                activeSpaceId={p.activeSpaceId}
                isPinned={p.isPinned}
                ready={p.effectiveReady}
                environmentCount={p.effectiveEnvCount}
                demoResult={p.effectiveDemoResult}
                loadError={p.effectiveLoadError}
                onRetryLoad={p.onRetryLoad}
                onStart={p.onStart}
                onTabCreate={p.onTabCreate}
                onTogglePin={p.onTogglePin}
              />
            )}
            {p.simLayout?.emulated && (
              <SimulatedViewportBackdrop
                container={p.splitPageRect}
                layout={p.simLayout}
                roundedOuter={!p.devToolsDocked}
                onReset={p.onResetViewportPreset}
              />
            )}
            {p.devToolsDocked && p.devToolsGap && isDockedDevToolsMode(p.devToolsDock) && (
              <DevToolsResizeHandle
                dock={p.devToolsDock}
                size={p.effectiveDevToolsSize}
                viewport={p.stageViewport}
                gap={p.devToolsGap}
                onResize={p.onResizeDevTools}
                onReset={p.onResetDevToolsSize}
              />
            )}
            {p.showTargetUrl && <TargetUrlPreviewPill url={p.hoverUrl} />}
          </div>
        )}
      </div>

      {p.inspectorOpen && !p.inspectorMaximized && !p.isBottomDock && (
        <PanelResizer
          label="调整右侧工作台宽度"
          controls="warren-inspector-pane"
          direction="right"
          value={p.effectiveInspectorWidth}
          defaultValue={INSPECTOR_WIDTH.default}
          min={INSPECTOR_WIDTH.min}
          max={Math.max(INSPECTOR_WIDTH.min, p.rightInspectorBudgetMax)}
          onResize={p.onInspectorWidthChange}
          onResizeEnd={p.onInspectorWidthCommit}
          onReset={() => {
            p.onInspectorWidthChange(INSPECTOR_WIDTH.default);
            p.onInspectorWidthCommit(INSPECTOR_WIDTH.default);
          }}
        />
      )}

      {p.inspectorOpen && (
        <div
          id="warren-inspector-pane"
          data-slot="inspector-pane"
          data-dock={p.inspectorDock}
          style={
            p.inspectorMaximized
              ? undefined
              : p.isBottomDock
                ? { height: `${p.effectiveInspectorHeight}px` }
                : { width: `${p.effectiveInspectorWidth}px` }
          }
          className={cn(
            'flex min-h-0 min-w-0 flex-col overflow-hidden bg-canvas',
            p.inspectorMaximized
              ? 'flex-1'
              : p.isBottomDock
                ? 'w-full shrink-0 border-t border-border'
                : 'warren-side-panel-enter h-full shrink-0 border-l border-border',
          )}
        >
          {!p.inspectorMaximized && p.isBottomDock && (
            <InspectorResizeHandle
              controls="warren-inspector-pane"
              value={p.effectiveInspectorHeight}
              defaultValue={INSPECTOR_HEIGHT.default}
              min={INSPECTOR_HEIGHT.min}
              max={() =>
                p.computeMaxBottomInspectorHeight(p.stageContainerRef.current?.getBoundingClientRect().height ?? 0)
              }
              onResize={p.onInspectorHeightChange}
              onResizeEnd={p.onInspectorHeightCommit}
              onReset={() => {
                p.onInspectorHeightChange(INSPECTOR_HEIGHT.default);
                p.onInspectorHeightCommit(INSPECTOR_HEIGHT.default);
              }}
            />
          )}
          <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
            <EnvironmentInspector
              current={p.current}
              events={p.events}
              snapshot={p.snapshot ?? undefined}
              snapshotLoading={p.snapshotLoading}
              snapshotError={p.activeSnapshotError}
              consoleEntries={p.consoleEntries}
              networkEntries={p.networkEntries}
              netRules={p.netRules}
              netHits={p.netHits}
              onNetRuleToggle={(ruleId, enabled) => p.current && p.onNetRuleToggle(p.current.id, ruleId, enabled)}
              activeTab={p.activeInspectorTab}
              onTabChange={(tab) => {
                setInspectorTab(tab);
                if (tab === 'storage' && p.current) p.onReadCookies(p.current.id);
              }}
              onRefreshSnapshot={() => p.current && p.onRefreshSnapshot(p.current.id)}
              onRefreshCookies={() => p.current && p.onReadCookies(p.current.id)}
              cookies={p.cookies}
              cookiesLoading={p.cookiesLoading}
              cookiesError={p.cookiesError}
              pluginTabs={p.pluginTabs}
              environmentId={p.current?.id}
              space={p.activeSpaceId}
              activeTabId={p.activeTabId}
              documentVersion={p.activeTabDocumentVersion}
              pageKey={p.activePageKey}
              layoutMode={p.spaceLayoutMode}
              url={p.currentUrl}
              onOpenPluginPage={(pluginId, surfaceId) => openPluginPage(pluginId, surfaceId)}
              dock={p.inspectorDock}
              onToggleDock={() => p.onInspectorDockChange(p.isBottomDock ? 'right' : 'bottom')}
              maximized={p.inspectorMaximized}
              onToggleMaximize={p.onToggleInspectorMaximize}
              onClose={p.onCloseInspector}
            />
          </div>
        </div>
      )}
    </div>
  );
}
