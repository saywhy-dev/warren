import type { RefObject } from 'react';
import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { StatusDot } from '@/components/ui/status-dot';
import { cn } from '@/lib/utils';
import { redactUrl } from '@shared/redact';
import type { Environment, PageKey, SpaceId } from '@shared/types';
import { StageEmptyPlaceholder } from './stage-overlays';

interface Props {
  current: Environment;
  personStageRef?: RefObject<HTMLDivElement | null>;
  agentStageRef?: RefObject<HTMLDivElement | null>;
  onStart: (id: string) => void;
  onTabCreate: (id: string, space: SpaceId) => void;
  onTakeover?: (id: string, options?: { expectedKey?: Partial<PageKey> }) => void;
  onRelease?: (id: string) => void;
}

/**
 * 双面同屏舞台：左侧固定承载「我的空间」人工浏览视口，右侧实时镜像「Agent 空间」并提供接管/交还控制。
 */
export function SplitStagePane({
  current,
  personStageRef,
  agentStageRef,
  onStart,
  onTabCreate,
  onTakeover,
  onRelease,
}: Props) {
  const personSpace = (current.spaces ?? []).find((space) => space.id === 'person');
  const agentSpace = (current.spaces ?? []).find((space) => space.id === 'agent');
  const agentOperating = Boolean(
    agentSpace?.owner === 'agent' || (agentSpace?.agentSession?.active ?? current.agentSession?.active),
  );
  const agentTakenOver = Boolean(agentSpace?.owner === 'human');
  // 仅读取「我的空间」自身标签 URL，空态时不回退串显 Agent 空间或全局 currentUrl
  const personTabUrl =
    personSpace?.tabs.find((tab) => tab.id === personSpace.activeTabId)?.url || personSpace?.tabs[0]?.url || '';
  const safePersonUrl = personTabUrl ? redactUrl(personTabUrl) : '';

  const handleRelease = () => {
    if (onRelease) {
      onRelease(current.id);
      return;
    }
    void window.envApi.release(current.id, 'agent').catch((err) => {
      console.warn('[warren] release agent space failed:', err instanceof Error ? err.message : String(err));
    });
  };

  const agentActiveTab = agentSpace?.activeTabId
    ? agentSpace.tabs.find((tab) => tab.id === agentSpace.activeTabId)
    : agentSpace?.tabs[0];
  const agentExpectedKey: Partial<PageKey> | undefined =
    agentActiveTab && !agentActiveTab.sleeping
      ? {
          envId: current.id,
          spaceId: 'agent',
          tabId: agentActiveTab.id,
          documentVersion: agentActiveTab.documentVersion ?? 1,
        }
      : undefined;

  const handleTakeover = () => {
    const options = agentExpectedKey ? { expectedKey: agentExpectedKey } : undefined;
    if (onTakeover) {
      onTakeover(current.id, options);
      return;
    }
    void window.envApi.takeover(current.id, 'agent', options).catch((err) => {
      console.warn('[warren] takeover agent space failed:', err instanceof Error ? err.message : String(err));
    });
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
          <span className="flex min-w-0 items-center gap-1.5 truncate font-medium text-foreground">
            <StatusDot
              tone={agentOperating ? 'info' : agentTakenOver ? 'success' : 'idle'}
              className={cn(agentOperating && 'animate-pulse')}
            />
            <span className="truncate">Agent 空间</span>
            <span className="shrink-0 text-[length:var(--font-size-micro)] font-normal text-muted-foreground">
              {agentOperating ? '托管中' : agentTakenOver ? '接管中' : '空闲'}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {agentTakenOver ? (
              <Button
                size="xs"
                variant="outline"
                data-slot="split-agent-release"
                className="h-5 rounded-full px-2 text-[11px]"
                onClick={handleRelease}
              >
                <Icon name="Release" className="size-3" />
                交还给 Agent
              </Button>
            ) : agentOperating ? (
              <Button
                size="xs"
                variant="secondary"
                data-slot="split-agent-takeover"
                className="h-5 rounded-full px-2 text-[11px]"
                onClick={handleTakeover}
              >
                <Icon name="Grab" className="size-3" />
                接管
              </Button>
            ) : null}
          </div>
        </div>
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
