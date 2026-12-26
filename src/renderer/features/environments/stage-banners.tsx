import { Badge } from '@/components/ui/badge';
import { Button, IconButton } from '@/components/ui/button';
import { Icon } from '@/components/icons';
import { controlStateLabel, formatAgentRecoverHint, formatInactiveDuration } from '@/lib/labels';
import { cn } from '@/lib/utils';
import type { ControlSummary, SpaceId } from '@shared/types';
import { AgentConnectionDiagnosticsCard } from './stage-overlays';

interface StageDemoBannerProps {
  envId: string;
  activeSpaceId: SpaceId;
  splitActive: boolean;
  diagnosticsOpen: boolean;
  onToggleDiagnostics: () => void;
  onCloseDiagnostics: () => void;
  onOpenAgentSpace: () => void;
  onCleanupDemo: () => void;
  onDismissDemo: () => void;
}

export function StageDemoBanner({
  envId,
  activeSpaceId,
  splitActive,
  diagnosticsOpen,
  onToggleDiagnostics,
  onCloseDiagnostics,
  onOpenAgentSpace,
  onCleanupDemo,
  onDismissDemo,
}: StageDemoBannerProps) {
  return (
    <div
      data-slot="onboarding-demo-banner"
      className="flex shrink-0 flex-col gap-2 border-b border-accent-strong/25 bg-accent-soft/60 px-3 py-2 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Badge variant="info" className="shrink-0">
            本地内置演示
          </Badge>
          <span className="min-w-0 text-[12px] leading-snug text-foreground">
            “我的空间”与“Agent 空间”已在本地沙盘完成一次示例标记，可点击切到 Agent 查看、体验接管或结束托管
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {activeSpaceId !== 'agent' && !splitActive && (
            <Button size="xs" variant="secondary" data-slot="demo-open-agent-space" onClick={onOpenAgentSpace}>
              <Icon name="Robot" className="size-3" />
              切到 Agent 查看
            </Button>
          )}
          <Button size="xs" variant="outline" data-slot="demo-connect-agent" onClick={onToggleDiagnostics}>
            <Icon name="Code" className="size-3" />
            连接已有 Agent
          </Button>
          <Button size="xs" variant="outline" data-slot="demo-cleanup-button" onClick={onCleanupDemo}>
            <Icon name="Trash" className="size-3" />
            清理示例环境
          </Button>
          <IconButton size="icon-xs" variant="ghost" aria-label="收起示例引导" onClick={onDismissDemo}>
            <Icon name="X" />
          </IconButton>
        </div>
      </div>
      {diagnosticsOpen && (
        <AgentConnectionDiagnosticsCard
          envId={envId}
          demoCompleted
          onClose={onCloseDiagnostics}
          className="max-w-full"
        />
      )}
    </div>
  );
}

export function StageHumanTakeoverBar({
  controlSummary,
  onRelease,
}: {
  controlSummary?: ControlSummary;
  onRelease: () => void;
}) {
  return (
    <div
      data-slot="human-takeover-bar"
      className="flex min-h-7 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-success/30 bg-success-soft/60 px-3 py-1 text-xs text-foreground"
    >
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        <span className="size-1.5 shrink-0 rounded-full bg-[var(--success)]" aria-hidden />
        <span className="truncate font-medium">你正在接管 Agent 空间</span>
        <span className="hidden truncate text-muted-foreground sm:inline">
          · {controlSummary ? formatAgentRecoverHint(controlSummary.canAgentRecover) : '可直接操作当前页面'}
        </span>
      </span>
      <Button
        size="xs"
        variant="outline"
        data-slot="human-takeover-release"
        className="h-5 shrink-0 rounded-full border-success/40 bg-background/80 px-2.5 text-[11px] whitespace-nowrap hover:bg-background"
        onClick={onRelease}
      >
        <Icon name="Release" className="size-3" />
        交还给 Agent
      </Button>
    </div>
  );
}

function controlSummaryDescription(cs: ControlSummary): string {
  switch (cs.state) {
    case 'acting':
      return [cs.callerLabel, cs.currentOrLastAction].filter(Boolean).join('：') || '正在执行步骤';
    case 'awaiting-approval':
      return [cs.callerLabel, cs.currentOrLastAction].filter(Boolean).join(' · ') || '等待你确认首次控制权';
    case 'locked-standby':
      return cs.callerLabel ? `${cs.callerLabel} 持锁待命，当前无在途动作` : '已持有写锁，当前无在途动作';
    case 'waiting-next-step': {
      const action = cs.currentOrLastAction ? `上次操作：${cs.currentOrLastAction}` : '已释放瞬时写锁，保留托管会话';
      const elapsed = cs.inactiveMs !== undefined ? `（${formatInactiveDuration(cs.inactiveMs)}）` : '';
      return `${action}${elapsed}`;
    }
    case 'inactive-warning': {
      const action = cs.currentOrLastAction ? ` · 上次操作：${cs.currentOrLastAction}` : '';
      return `长时间无新动作（${formatInactiveDuration(cs.inactiveMs)}）${action} · 调用方可能仍在长耗时推理，也可能已异常退出`;
    }
    case 'human-takeover':
      return formatAgentRecoverHint(cs.canAgentRecover);
    default:
      return '';
  }
}

interface StageAgentControlBarProps {
  controlSummary: ControlSummary;
  onRelease: () => void;
  onApproveControl: () => void;
  onRejectControl: () => void;
  onTakeover: () => void;
  onFinishSession: () => void;
}

export function StageAgentControlBar({
  controlSummary,
  onRelease,
  onApproveControl,
  onRejectControl,
  onTakeover,
  onFinishSession,
}: StageAgentControlBarProps) {
  const isWarning = controlSummary.state === 'inactive-warning' || controlSummary.state === 'awaiting-approval';
  const isTakeover = controlSummary.state === 'human-takeover';
  const desc = controlSummaryDescription(controlSummary);

  return (
    <div
      data-slot="agent-control-bar"
      data-control-state={controlSummary.state}
      className={cn(
        'flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1 text-xs',
        isWarning
          ? 'border-warning/35 bg-warning-soft/70 text-warning-text'
          : isTakeover
            ? 'border-success/30 bg-success-soft/60 text-success-text'
            : 'border-accent-strong/25 bg-accent-soft/55 text-foreground',
      )}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        <Icon name={isWarning ? 'AlertTriangle' : isTakeover ? 'User' : 'Robot'} className="size-3.5 shrink-0" />
        <span className="shrink-0 font-semibold">{controlStateLabel(controlSummary.state)}</span>
        {desc && (
          <span
            className={cn(
              'truncate',
              (controlSummary.state === 'locked-standby' || controlSummary.state === 'waiting-next-step') &&
                'text-muted-foreground',
              (controlSummary.state === 'acting' || isTakeover) && 'text-foreground/85',
            )}
          >
            · {desc}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {isTakeover ? (
          <Button
            size="xs"
            variant="outline"
            data-slot="agent-control-release"
            className="h-5 rounded-full px-2.5 text-[11px] whitespace-nowrap"
            onClick={onRelease}
          >
            <Icon name="Release" className="size-3" />
            交还给 Agent
          </Button>
        ) : controlSummary.state === 'awaiting-approval' ? (
          <>
            <Button
              size="xs"
              variant="default"
              data-slot="agent-control-approve-control"
              className="h-5 rounded-full px-2.5 text-[11px] whitespace-nowrap"
              onClick={onApproveControl}
            >
              <Icon name="Check" className="size-3" />
              批准接管
            </Button>
            <Button
              size="xs"
              variant="outline"
              data-slot="agent-control-reject-control"
              className="h-5 rounded-full px-2.5 text-[11px] whitespace-nowrap"
              onClick={onRejectControl}
            >
              <Icon name="X" className="size-3" />
              拒绝
            </Button>
          </>
        ) : (
          <>
            <Button
              size="xs"
              variant="secondary"
              data-slot="agent-control-takeover"
              className="h-5 rounded-full px-2.5 text-[11px] whitespace-nowrap"
              onClick={onTakeover}
            >
              <Icon name="Grab" className="size-3" />
              由我接管页面
            </Button>
            <Button
              size="xs"
              variant="outline"
              data-slot="agent-control-finish"
              className="h-5 rounded-full px-2.5 text-[11px] whitespace-nowrap"
              onClick={onFinishSession}
            >
              仅结束本次托管
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
