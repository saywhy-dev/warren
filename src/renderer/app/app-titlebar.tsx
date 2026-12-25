import { EnvironmentSpaceSwitcher } from '@/features/environments/environment-space-switcher';
import { EnvironmentTabstrip } from '@/features/environments/environment-tabstrip';
import { cn } from '@/lib/utils';
import type { Environment, SpaceId, TabRef, TabState } from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

const DRAG_CLASS = 'select-none [app-region:drag] [-webkit-app-region:drag]';
const NO_DRAG_CLASS = '[app-region:no-drag] [-webkit-app-region:no-drag]';

interface Props {
  environment?: Environment;
  activeSpaceId: SpaceId;
  tabs: TabState[];
  activeTabId?: string;
  running: boolean;
  locked: boolean;
  canNavigate: boolean;
  /** 左环境轨处于 62px 紧凑图标轨态时，macOS 上预留最小避让以免绿色窗口按钮贴边。 */
  sidebarCompact?: boolean;
  splitActive?: boolean;
  canSplit?: boolean;
  splitDisabledReason?: string;
  onSpaceSelect: (id: string, space: SpaceId) => void;
  onToggleSplit?: () => void;
  onTabSelect: (id: string, space: SpaceId, ref: TabRef) => void;
  onTabClose: (id: string, space: SpaceId, ref: TabRef) => void;
  onTabCreate: (id: string, space: SpaceId) => void;
  onTabReload: (ref?: TabRef) => void;
  onTabHardReload: (ref?: TabRef) => void;
  onTabCloseOthers: (id: string, space: SpaceId, ref: TabRef) => void;
  onTabCloseRight: (id: string, space: SpaceId, ref: TabRef) => void;
  onTabReorder: (id: string, space: SpaceId, from: number, to: number) => void;
  onTabToggleMute: (id: string, space: SpaceId, ref: TabRef, muted: boolean) => void;
  onTabSleep?: (id: string, space: SpaceId, ref: TabRef) => void;
}

/**
 * 右侧舞台顶部宽敞真 Tab 融合栏：
 * - 左侧仅保留紧凑空间切换器（我的 | Agent），全宽释放给浏览器真实标签条，Active Tab 无缝融入下方画布卡片；
 * - Agent 托管控制（接管 / 结束 / 查看轨迹）已迁至透明原生 `'shield'` 液态玻璃灵动岛，不再重复占用顶栏宽度。
 */
export function AppTitlebar({
  environment,
  activeSpaceId,
  tabs,
  activeTabId,
  running,
  locked,
  canNavigate,
  sidebarCompact = false,
  splitActive = false,
  canSplit = true,
  splitDisabledReason,
  onSpaceSelect,
  onToggleSplit,
  onTabSelect,
  onTabClose,
  onTabCreate,
  onTabReload,
  onTabHardReload,
  onTabCloseOthers,
  onTabCloseRight,
  onTabReorder,
  onTabToggleMute,
  onTabSleep,
}: Props) {
  const compactDarwinClearance = sidebarCompact && hostEnvApi.platform === 'darwin';

  return (
    <header
      data-slot="app-header"
      className={cn(
        'relative z-10 -mb-px flex h-[var(--shell-top-row-height)] w-full min-w-0 shrink-0 items-center gap-1.5 overflow-hidden bg-transparent pr-2',
        compactDarwinClearance ? 'pl-[18px]' : 'pl-2',
        DRAG_CLASS,
      )}
    >
      {environment && running && (environment.spaces?.length ?? 0) > 0 && (
        <div className={cn('flex shrink-0 items-center gap-1.5', NO_DRAG_CLASS)}>
          <EnvironmentSpaceSwitcher
            spaces={environment.spaces ?? []}
            activeSpaceId={activeSpaceId}
            leaseLabel={environment.leaseLabel}
            splitActive={splitActive}
            canSplit={canSplit}
            splitDisabledReason={splitDisabledReason}
            onSelect={(space) => onSpaceSelect(environment.id, space)}
            onToggleSplit={onToggleSplit}
          />
          <span className="h-3.5 w-px shrink-0 bg-border-strong" aria-hidden />
        </div>
      )}

      <div className="flex h-full min-w-0 flex-1 items-center overflow-hidden">
        {environment && running ? (
          <EnvironmentTabstrip
            tabs={tabs}
            activeTabId={activeTabId}
            scopeKey={`${environment.id}:${activeSpaceId}`}
            disabled={!running}
            locked={locked}
            canReload={canNavigate}
            onSelect={(ref) => onTabSelect(environment.id, activeSpaceId, ref)}
            onClose={(ref) => onTabClose(environment.id, activeSpaceId, ref)}
            onCreate={() => onTabCreate(environment.id, activeSpaceId)}
            onReload={onTabReload}
            onHardReload={onTabHardReload}
            onCloseOthers={(ref) => onTabCloseOthers(environment.id, activeSpaceId, ref)}
            onCloseRight={(ref) => onTabCloseRight(environment.id, activeSpaceId, ref)}
            onReorder={(from, to) => onTabReorder(environment.id, activeSpaceId, from, to)}
            onToggleMute={(ref, muted) => onTabToggleMute(environment.id, activeSpaceId, ref, muted)}
            onSleep={onTabSleep ? (ref) => onTabSleep(environment.id, activeSpaceId, ref) : undefined}
          />
        ) : null}
      </div>
    </header>
  );
}
