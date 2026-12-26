import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { StatusDot, type StatusDotTone } from '@/components/ui/status-dot';
import { cn } from '@/lib/utils';
import type { EnvironmentSpace, SpaceId } from '@shared/types';

interface Props {
  spaces: EnvironmentSpace[];
  activeSpaceId: SpaceId;
  leaseLabel?: string;
  splitActive?: boolean;
  canSplit?: boolean;
  splitDisabledReason?: string;
  onSelect: (space: SpaceId) => void;
  onToggleSplit?: () => void;
}

function isAgentSpaceOperating(space?: EnvironmentSpace): boolean {
  return space?.owner === 'agent' || Boolean(space?.agentSession?.active);
}

function agentTone(space?: EnvironmentSpace): StatusDotTone {
  if (isAgentSpaceOperating(space)) return 'info';
  if (space?.owner === 'human') return 'success';
  return 'idle';
}

/** Space 是 Environment 里的控制分组，不是另一个 Environment（OpenBot SlidingTabs 三段胶囊交互）。 */
export function EnvironmentSpaceSwitcher({
  spaces,
  activeSpaceId,
  leaseLabel,
  splitActive = false,
  canSplit = true,
  splitDisabledReason,
  onSelect,
  onToggleSplit,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const thumbRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const thumb = thumbRef.current;
    if (!container || !thumb) return;
    let initialized = false;
    const sync = () => {
      const activeEl = container.querySelector<HTMLElement>('[data-active="true"]');
      if (!activeEl) {
        thumb.style.opacity = '0';
        return;
      }
      if (!initialized) container.dataset.initializing = 'true';
      thumb.style.opacity = '1';
      thumb.style.width = `${activeEl.offsetWidth}px`;
      thumb.style.transform = `translate3d(${activeEl.offsetLeft}px, 0, 0)`;
      if (!initialized) {
        void thumb.getBoundingClientRect();
        delete container.dataset.initializing;
        initialized = true;
      }
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(container);
    return () => observer.disconnect();
  }, [activeSpaceId, spaces, splitActive]);

  if (!spaces.length) return null;
  const agent = spaces.find((space) => space.id === 'agent');
  const splitDisabled = !canSplit && !splitActive;
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % spaces.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + spaces.length) % spaces.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = spaces.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const targetSpace = spaces[nextIndex];
    if (!targetSpace) return;
    tabRefs.current[nextIndex]?.focus();
    onSelect(targetSpace.id);
  };
  return (
    <div
      ref={containerRef}
      data-slot="space-switcher"
      className="relative flex h-[var(--control-height-icon)] shrink-0 items-center gap-[3px] rounded-[var(--control-radius)] bg-tabs-bar p-[3px] [box-shadow:inset_0_0_0_1px_var(--border)]"
    >
      <span ref={thumbRef} aria-hidden data-slot="space-switcher-thumb" className="warren-sliding-pill opacity-0" />
      <div role="tablist" aria-label="环境空间" className="flex h-full items-center gap-[3px]">
        {spaces.map((space, index) => {
          const active = !splitActive && space.id === activeSpaceId;
          const isFocusable = splitActive ? space.id === activeSpaceId : active;
          const agentRunning = space.id === 'agent' && isAgentSpaceOperating(space);
          const agentCaller = space.agentSession?.label || leaseLabel || 'AI';
          const agentThinking = space.owner !== 'agent' && space.agentSession?.phase === 'thinking';
          const agentState =
            space.id === 'agent'
              ? agentRunning
                ? `${agentCaller} ${agentThinking ? '思考中（托管常驻）' : '操作中'}${active ? '' : ' · 点击查看'}`
                : space.owner === 'human'
                  ? '你接管中'
                  : 'Agent 空间空闲（可自由操作）'
              : '';
          return (
            <Button
              key={space.id}
              ref={(el) => {
                tabRefs.current[index] = el;
              }}
              role="tab"
              tabIndex={isFocusable ? 0 : -1}
              size="xs"
              variant="ghost"
              className={cn(
                'relative z-10 h-full gap-1 border-0 hover:bg-transparent active:scale-100',
                active ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground',
              )}
              data-space={space.id}
              data-active={active ? 'true' : undefined}
              aria-selected={active}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              onClick={() => onSelect(space.id)}
              title={agentState || space.label}
            >
              {space.id === 'agent' && (
                <StatusDot tone={agentTone(agent)} className={cn(agentRunning && 'animate-pulse')} />
              )}
              {space.id === 'person' ? '我的' : 'Agent'}
              <span className="font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums">
                {space.tabs.length}
              </span>
            </Button>
          );
        })}
      </div>
      {onToggleSplit && (
        <Button
          size="xs"
          variant="ghost"
          className={cn(
            'relative z-10 h-full gap-1 border-0 hover:bg-transparent active:scale-100',
            splitActive ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground',
          )}
          data-space="split"
          data-active={splitActive ? 'true' : undefined}
          aria-pressed={splitActive}
          disabled={splitDisabled}
          onClick={onToggleSplit}
          title={
            splitDisabled
              ? (splitDisabledReason ?? '窗口宽度 ≥960px 可启用双面同屏')
              : splitActive
                ? '退出双面同屏 (⌘\\)'
                : '双面同屏 (⌘\\)'
          }
        >
          <Icon name="DockRight" className="size-3" />
          双面
        </Button>
      )}
    </div>
  );
}
