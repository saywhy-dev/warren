import type { RefObject } from 'react';
import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { StatusDot } from '@/components/ui/status-dot';
import { controlStateLabel, formatAgentRecoverHint, formatInactiveDuration } from '@/lib/labels';
import { cn } from '@/lib/utils';
import { environmentActions } from '@/state/environment-store';
import { redactUrl } from '@shared/redact';
import type { Environment, PageKey, SpaceId } from '@shared/types';
import { getAgentExpectedKey, StageEmptyPlaceholder } from './stage-overlays';
import { hostEnvApi } from '@/lib/host-bridge';

interface Props {
  current: Environment;
  personStageRef?: RefObject<HTMLDivElement | null>;
  agentStageRef?: RefObject<HTMLDivElement | null>;
  onStart: (id: string) => void;
  onTabCreate: (id: string, space: SpaceId) => void;
  onTakeover?: (id: string, options?: { expectedKey?: Partial<PageKey> }) => void;
  onRelease?: (id: string) => void;
  onFinishSession?: (id: string) => void;
  onApproveControl?: (id: string) => void;
  onRejectControl?: (id: string) => void;
}

function SplitAgentActions({
  effectiveControlState,
  showActiveControls,
  controlSummary,
  onRelease,
  onApproveControl,
  onRejectControl,
  onTakeover,
  onFinishSession,
}: {
  effectiveControlState: string;
  showActiveControls: boolean;
  controlSummary?: Environment['controlSummary'];
  onRelease: () => void;
  onApproveControl: () => void;
  onRejectControl: () => void;
  onTakeover: () => void;
  onFinishSession: () => void;
}) {
  if (effectiveControlState === 'human-takeover') {
    return (
      <Button
        size="xs"
        variant="outline"
        data-slot="split-agent-release"
        className="h-5 rounded-full px-2 text-[11px] whitespace-nowrap"
        title={controlSummary ? formatAgentRecoverHint(controlSummary.canAgentRecover) : undefined}
        onClick={onRelease}
      >
        <Icon name="Release" className="size-3" />
        交还给 Agent
      </Button>
    );
  }
  if (effectiveControlState === 'awaiting-approval') {
    return (
      <>
        <Button
          size="xs"
          variant="default"
          data-slot="split-agent-approve-control"
          className="h-5 rounded-full px-2 text-[11px] whitespace-nowrap"
          onClick={onApproveControl}
        >
          <Icon name="Check" className="size-3" />
          批准接管
        </Button>
        <Button
          size="xs"
          variant="outline"
          data-slot="split-agent-reject-control"
          className="h-5 rounded-full px-2 text-[11px] whitespace-nowrap"
          onClick={onRejectControl}
        >
          <Icon name="X" className="size-3" />
          拒绝
        </Button>
      </>
    );
  }
  if (!showActiveControls) return null;
  return (
    <>
      <Button
        size="xs"
        variant="secondary"
        data-slot="split-agent-takeover"
        className="h-5 rounded-full px-2 text-[11px] whitespace-nowrap"
        onClick={onTakeover}
      >
        <Icon name="Grab" className="size-3" />
        由我接管页面
      </Button>
      <Button
        size="xs"
        variant="ghost"
        data-slot="split-agent-finish"
        className="h-5 rounded-full px-2 text-[11px] whitespace-nowrap"
        onClick={onFinishSession}
      >
        仅结束本次托管
      </Button>
    </>
  );
}

function resolveSplitDotTone(state: string): 'warning' | 'success' | 'idle' | 'info' {
  if (state === 'awaiting-approval' || state === 'inactive-warning') return 'warning';
  if (state === 'human-takeover') return 'success';
  if (state === 'idle') return 'idle';
  return 'info';
}

function deriveSplitAgentMeta(current: Environment) {
  const personSpace = (current.spaces ?? []).find((space) => space.id === 'person');
  const agentSpace = (current.spaces ?? []).find((space) => space.id === 'agent');
  const controlSummary = current.controlSummary;
  const agentOperating = Boolean(
    agentSpace?.owner === 'agent' || (agentSpace?.agentSession?.active ?? current.agentSession?.active),
  );
  const agentTakenOver = Boolean(
    controlSummary?.state === 'human-takeover' || current.owner === 'human' || agentSpace?.owner === 'human',
  );
  const effectiveControlState =
    controlSummary?.state ?? (agentTakenOver ? 'human-takeover' : agentOperating ? 'acting' : 'idle');
  const personTabUrl =
    personSpace?.tabs.find((tab) => tab.id === personSpace.activeTabId)?.url || personSpace?.tabs[0]?.url || '';
  const stateText = controlSummary
    ? controlStateLabel(controlSummary.state)
    : agentOperating
      ? '托管中'
      : agentTakenOver
        ? '接管中'
        : '空闲';
  const stateDetail = controlSummary?.callerLabel
    ? `${controlSummary.callerLabel}${controlSummary.currentOrLastAction ? ` · ${controlSummary.currentOrLastAction}` : ''}`
    : controlSummary?.currentOrLastAction;
  return {
    personSpace,
    agentSpace,
    controlSummary,
    agentOperating,
    effectiveControlState,
    safePersonUrl: personTabUrl ? redactUrl(personTabUrl) : '',
    stateText,
    stateDetail,
  };
}

/**
 * 双面同屏舞台：左侧固定承载「我的空间」人工浏览视口，右侧实时镜像「Agent 空间」并提供接管/审批/结束托管/交还控制。
 */
export function SplitStagePane({
  current,
  personStageRef,
  agentStageRef,
  onStart,
  onTabCreate,
  onTakeover,
  onRelease,
  onFinishSession,
  onApproveControl,
  onRejectControl,
}: Props) {
  const {
    personSpace,
    agentSpace,
    controlSummary,
    agentOperating,
    effectiveControlState,
    safePersonUrl,
    stateText,
    stateDetail,
  } = deriveSplitAgentMeta(current);
  const showActiveControls = effectiveControlState !== 'idle' && effectiveControlState !== 'human-takeover';
  const showWarningStrip = effectiveControlState === 'inactive-warning';
  const dotTone = resolveSplitDotTone(effectiveControlState);
  const agentExpectedKey = getAgentExpectedKey(current);

  const handleRelease = () => {
    if (onRelease) onRelease(current.id);
    else {
      void hostEnvApi.release(current.id, 'agent').catch((err) => {
        console.warn('[warren] release agent space failed:', err instanceof Error ? err.message : String(err));
      });
    }
  };
  const handleFinishSession = () => {
    if (onFinishSession) onFinishSession(current.id);
    else {
      void hostEnvApi.finishAgentSession(current.id).catch((err) => {
        console.warn('[warren] finish agent session failed:', err instanceof Error ? err.message : String(err));
      });
    }
  };
  const handleTakeover = () => {
    const options = agentExpectedKey ? { expectedKey: agentExpectedKey } : undefined;
    if (onTakeover) onTakeover(current.id, options);
    else {
      void hostEnvApi.takeover(current.id, 'agent', options).catch((err) => {
        console.warn('[warren] takeover agent space failed:', err instanceof Error ? err.message : String(err));
      });
    }
  };
  const handleApproveControl = () => {
    if (onApproveControl) onApproveControl(current.id);
    else void environmentActions.approveAgentControl(current.id);
  };
  const handleRejectControl = () => {
    if (onRejectControl) onRejectControl(current.id);
    else void environmentActions.rejectAgentControl(current.id);
  };

  return (
    <div data-slot="split-stage" className="flex h-full min-h-0 w-full min-w-0 gap-[6px]">
      <section
        data-slot="split-pane-person"
        aria-label="我的空间"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--shell-stage-radius)] border border-border-strong bg-canvas"
      >
        <div
          data-slot="split-pane-header-person"
          className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-border bg-sheet-inset px-2.5 text-xs"
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate font-medium text-foreground">
            <Icon name="User" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">我的空间 · 人工自由操作</span>
          </span>
          <span
            data-slot="split-pane-person-url"
            title={safePersonUrl || undefined}
            className="max-w-[48%] min-w-0 shrink truncate font-mono text-[length:var(--font-size-micro)] text-muted-foreground"
          >
            {safePersonUrl}
          </span>
        </div>
        <div
          ref={personStageRef}
          data-slot="stage-placeholder-person"
          className="relative min-h-0 flex-1 overflow-hidden bg-canvas"
        >
          {(!personSpace || personSpace.tabs.length === 0) && (
            <StageEmptyPlaceholder
              current={current}
              running
              locked={false}
              activeSpaceId="person"
              onStart={onStart}
              onTabCreate={onTabCreate}
            />
          )}
        </div>
      </section>

      <section
        data-slot="split-pane-agent"
        aria-label="Agent 空间"
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--shell-stage-radius)] border border-border-strong bg-canvas"
      >
        <div
          data-slot="split-pane-header-agent"
          className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-border bg-sheet-inset px-2.5 text-xs"
        >
          <span
            className="flex min-w-0 items-center gap-1.5 truncate font-medium text-foreground"
            title={stateDetail || undefined}
          >
            <StatusDot
              tone={dotTone}
              className={cn(
                (effectiveControlState === 'acting' || effectiveControlState === 'awaiting-approval') &&
                  'animate-pulse',
              )}
            />
            <span className="truncate">Agent 空间</span>
            <span
              data-slot="split-agent-state"
              data-control-state={effectiveControlState}
              className={cn(
                'shrink-0 text-[length:var(--font-size-micro)] font-normal',
                effectiveControlState === 'inactive-warning' || effectiveControlState === 'awaiting-approval'
                  ? 'text-warning-text'
                  : 'text-muted-foreground',
              )}
            >
              {stateText}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <SplitAgentActions
              effectiveControlState={effectiveControlState}
              showActiveControls={showActiveControls}
              controlSummary={controlSummary}
              onRelease={handleRelease}
              onApproveControl={handleApproveControl}
              onRejectControl={handleRejectControl}
              onTakeover={handleTakeover}
              onFinishSession={handleFinishSession}
            />
          </div>
        </div>
        {effectiveControlState === 'human-takeover' && controlSummary && (
          <div
            data-slot="split-agent-takeover-hint"
            className="flex shrink-0 items-center gap-1.5 border-b border-success/30 bg-success-soft/60 px-2.5 py-1 text-[11px] text-success-text"
          >
            <Icon name="User" className="size-3 shrink-0" />
            <span className="truncate">{formatAgentRecoverHint(controlSummary.canAgentRecover)}</span>
          </div>
        )}
        {showWarningStrip && controlSummary && (
          <div
            data-slot="split-agent-warning"
            className="flex shrink-0 items-center gap-1.5 border-b border-warning/30 bg-warning-soft px-2.5 py-1 text-[11px] text-warning-text"
          >
            <Icon name="AlertTriangle" className="size-3 shrink-0" />
            <span className="truncate">
              长时间无活动（{formatInactiveDuration(controlSummary.inactiveMs)}）
              {controlSummary.currentOrLastAction ? ` · 上次操作：${controlSummary.currentOrLastAction}` : ''}
            </span>
          </div>
        )}
        <div
          ref={agentStageRef}
          data-slot="stage-placeholder-agent"
          className="relative min-h-0 flex-1 overflow-hidden bg-canvas"
        >
          {(!agentSpace || agentSpace.tabs.length === 0) && (
            <StageEmptyPlaceholder
              current={current}
              running
              locked={agentOperating}
              activeSpaceId="agent"
              onStart={onStart}
              onTabCreate={onTabCreate}
            />
          )}
        </div>
      </section>
    </div>
  );
}
