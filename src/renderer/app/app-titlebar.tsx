import { EnvironmentSpaceSwitcher } from '@/features/environments/environment-space-switcher';
import { EnvironmentTabstrip } from '@/features/environments/environment-tabstrip';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icons';
import { StatusDot } from '@/components/ui/status-dot';
import { cn } from '@/lib/utils';
import type { Environment, SpaceId, TabRef, TabState } from '@shared/types';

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
  onSpaceSelect: (id: string, space: SpaceId) => void;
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
  onTakeover: (id: string) => void;
  onRelease: (id: string) => void;
  onFinishAgentSession?: (id: string) => void;
}

/**
 * 右侧舞台顶部宽敞真 Tab 融合栏：
 * - 左侧仅保留紧凑空间切换器（我的 | Agent），中间全宽释放给浏览器真实标签条，Active Tab 无缝融入下方画布卡片；
 * - 过渡期保留 Agent 空间控制权胶囊，待 Wave 3 灵动岛落地后移除。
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
  onSpaceSelect,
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
  onTakeover,
  onRelease,
  onFinishAgentSession,
}: Props) {
  const agentSpace = (environment?.spaces ?? []).find((space) => space.id === 'agent');
  const agentOwner = agentSpace?.owner ?? environment?.owner ?? 'none';
  const agentSession = agentSpace?.agentSession ?? environment?.agentSession;
  const agentOperating = agentOwner === 'agent' || Boolean(agentSession?.active);
  const effectiveOwner = agentOwner === 'human' ? 'human' : agentOperating ? 'agent' : 'none';
  const agentPhase = agentOwner === 'agent' ? 'acting' : (agentSession?.phase ?? 'thinking');
  const agentCaller = agentSession?.label || environment?.leaseLabel || 'Agent';
  const compactDarwinClearance = sidebarCompact && window.envApi.platform === 'darwin';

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
            onSelect={(space) => onSpaceSelect(environment.id, space)}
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

      {/* 控制权胶囊过渡期仅在 Agent 空间出现：我的空间永远可写，不制造接管噪音 */}
      {environment && running && activeSpaceId === 'agent' && (
        <div className={cn('flex shrink-0 items-center', NO_DRAG_CLASS)}>
          <div
            data-slot="control-pill"
            data-owner={effectiveOwner}
            data-phase={effectiveOwner === 'agent' ? agentPhase : undefined}
            className={cn(
              'flex h-[var(--control-height-icon)] items-center gap-1.5 rounded-full border pr-1 pl-2.5 text-xs animate-in fade-in-0 slide-in-from-right-1 duration-150 motion-reduce:animate-none',
              effectiveOwner === 'agent' && 'border-accent-strong bg-accent-soft',
              effectiveOwner === 'human' && 'border-success/40 bg-success-soft',
              effectiveOwner === 'none' && 'border-border-strong bg-control',
            )}
          >
            <StatusDot
              tone={effectiveOwner === 'agent' ? 'info' : effectiveOwner === 'human' ? 'success' : 'idle'}
              className={cn(effectiveOwner === 'agent' && 'animate-pulse')}
            />
            <span className="max-w-[148px] truncate text-foreground">
              {effectiveOwner === 'agent'
                ? `${agentCaller} ${agentPhase === 'thinking' ? '思考中' : '操作中'}`
                : effectiveOwner === 'human'
                  ? '你正在接管'
                  : 'Agent 空闲 · 可自由操作'}
            </span>
            {effectiveOwner === 'human' ? (
              <Button
                size="xs"
                variant="secondary"
                className="h-[22px] rounded-full px-2.5"
                onClick={() => onRelease(environment.id)}
              >
                <Icon name="Release" />
                交还
              </Button>
            ) : effectiveOwner === 'agent' ? (
              <div className="flex items-center gap-1">
                <Button
                  size="xs"
                  variant="ghost"
                  title="立即暂停 AI 写入并接管页面"
                  className="h-[22px] rounded-full border border-accent-strong bg-accent-soft px-2.5 text-accent-text hover:bg-accent-strong/50"
                  onClick={() => onTakeover(environment.id)}
                >
                  <Icon name="Grab" />
                  接管
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  data-slot="finish-agent-session"
                  title="结束 AI 托管模式并关闭蒙层"
                  className="h-[22px] rounded-full px-2 text-muted-foreground hover:bg-danger-soft hover:text-danger-text"
                  onClick={() =>
                    onFinishAgentSession ? onFinishAgentSession(environment.id) : onRelease(environment.id)
                  }
                >
                  <Icon name="Stop" />
                  结束
                </Button>
              </div>
            ) : (
              <Button
                size="xs"
                variant="outline"
                title="锁定 Agent 空间，暂停 AI 自动介入"
                className="h-[22px] rounded-full px-2.5"
                onClick={() => onTakeover(environment.id)}
              >
                <Icon name="Grab" />
                暂停 AI
              </Button>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
