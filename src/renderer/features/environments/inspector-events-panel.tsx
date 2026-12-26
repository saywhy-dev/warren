import { Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button, IconButton } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { cn, isImeEvent } from '@/lib/utils';
import type { EventRecord, SnapshotResult } from '@shared/types';
import {
  AxTree,
  actorBadgeVariant,
  actorClass,
  actorDotClass,
  actorText,
  formatEntryClock,
  formatEventSummary,
} from './inspector-shared';

export function EventsInspectorPanel({
  totalCount,
  events,
  actorFilter,
  onlyCurrentEnv = false,
  onToggleOnlyCurrentEnv,
  query,
  expandedEventId,
  wide = false,
  onActorFilterChange,
  onQueryChange,
  onToggleExpand,
}: {
  totalCount: number;
  events: EventRecord[];
  actorFilter: 'all' | 'agent' | 'human' | 'system';
  onlyCurrentEnv?: boolean;
  onToggleOnlyCurrentEnv?: () => void;
  query: string;
  expandedEventId: string | null;
  wide?: boolean;
  onActorFilterChange: (next: 'all' | 'agent' | 'human' | 'system') => void;
  onQueryChange: (next: string) => void;
  onToggleExpand: (id: string) => void;
}) {
  const selectedEvent = wide ? (events.find((event) => event.id === expandedEventId) ?? events[0]) : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        className={cn(
          'flex shrink-0 gap-1.5 border-b border-border/60 px-2.5 py-1.5',
          wide ? 'flex-row items-center justify-between gap-2' : 'flex-col',
        )}
      >
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ['all', '全部'],
              ['agent', 'Agent'],
              ['human', '人工'],
              ['system', '系统'],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={value}
              type="button"
              size="xs"
              variant={actorFilter === value ? 'secondary' : 'ghost'}
              onClick={() => onActorFilterChange(value)}
              className={cn(
                'h-6 px-2 text-[length:var(--font-size-micro)]',
                actorFilter === value &&
                  'border-surface-selected-border bg-surface-tab-selected font-medium text-foreground',
              )}
            >
              {label}
            </Button>
          ))}
          {onToggleOnlyCurrentEnv && (
            <Button
              type="button"
              size="xs"
              variant={onlyCurrentEnv ? 'secondary' : 'outline'}
              aria-pressed={onlyCurrentEnv}
              onClick={onToggleOnlyCurrentEnv}
              className={cn(
                'h-6 px-2 text-[length:var(--font-size-micro)]',
                onlyCurrentEnv && 'border-surface-selected-border bg-surface-tab-selected font-medium text-foreground',
              )}
            >
              仅当前环境
            </Button>
          )}
        </div>
        <div className={cn('relative flex items-center', wide ? 'w-60 max-w-[40%] shrink-0' : 'w-full')}>
          <Icon name="Search" className="pointer-events-none absolute left-2 size-3 text-subtle-foreground" />
          <Input
            size="sm"
            value={query}
            data-slot="events-filter-input"
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (isImeEvent(event)) return;
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                event.stopPropagation();
                onQueryChange('');
              }
            }}
            placeholder="筛选轨迹…"
            aria-label="筛选事件"
            className="h-6 rounded-[var(--radius-sm)] pr-6 pl-6 text-[length:var(--font-size-micro)]"
          />
          {query && (
            <IconButton
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="清空轨迹搜索"
              onClick={() => onQueryChange('')}
              className="absolute top-1/2 right-1 -translate-y-1/2 rounded-full"
            >
              <Icon name="X" className="size-3" />
            </IconButton>
          )}
        </div>
      </div>

      {wide ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <ScrollArea data-slot="events-timeline-list" className="min-h-0 min-w-0 flex-1 border-r border-border">
            <div className="flex flex-col gap-0.5 px-2.5 py-2 text-xs leading-5">
              {events.length === 0 && (
                <p className="px-1.5 py-2 text-muted-foreground">
                  {totalCount === 0 ? '暂无轨迹事件。' : '没有匹配的轨迹记录。'}
                </p>
              )}
              {events.map((event) => {
                const isSelected = selectedEvent?.id === event.id;
                return (
                  <button
                    key={event.id}
                    type="button"
                    data-slot="event-row"
                    data-selected={isSelected ? 'true' : 'false'}
                    onClick={() => onToggleExpand(event.id)}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-[var(--radius-sm)] border border-transparent px-2 py-1 text-left transition-none outline-none hover:bg-surface-hover focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                      isSelected && 'border-surface-selected-border bg-surface-selected hover:bg-surface-selected',
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        actorDotClass[event.actor] ?? 'bg-subtle-foreground',
                      )}
                    />
                    <span className="shrink-0 font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums">
                      {formatEntryClock(event.createdAt)}
                    </span>
                    <span
                      className={cn(
                        'w-10 shrink-0 text-[length:var(--font-size-micro)] font-medium',
                        actorClass[event.actor],
                      )}
                    >
                      {actorText[event.actor] ?? event.actor}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-foreground">{formatEventSummary(event.message)}</span>
                    <span className="hidden shrink-0 font-mono text-[10px] text-subtle-foreground lg:inline">
                      {event.type}
                    </span>
                  </button>
                );
              })}
            </div>
          </ScrollArea>

          <ScrollArea data-slot="events-detail-pane" className="w-[42%] min-w-[240px] max-w-[480px] shrink-0">
            <div className="flex flex-col gap-2.5 p-3 text-xs">
              {!selectedEvent ? (
                <p className="text-muted-foreground">选择一条轨迹事件以查看完整消息与元数据。</p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={actorBadgeVariant[selectedEvent.actor] ?? 'secondary'}>
                      {actorText[selectedEvent.actor] ?? selectedEvent.actor}
                    </Badge>
                    <span className="font-mono text-[11px] text-muted-foreground">{selectedEvent.type}</span>
                    <span className="ml-auto font-mono text-[11px] text-subtle-foreground tabular-nums">
                      {formatEntryClock(selectedEvent.createdAt)}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-[var(--radius-sm)] border border-border bg-control px-2.5 py-1.5 text-[11px] text-muted-foreground">
                    <span>
                      环境：<span className="font-mono text-foreground">{selectedEvent.environmentId ?? '全局'}</span>
                    </span>
                    <span>
                      事件 ID：<span className="font-mono text-foreground">{selectedEvent.id}</span>
                    </span>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-muted-foreground">完整消息</span>
                    <pre className="m-0 rounded-[var(--radius-sm)] border border-border bg-control px-2.5 py-2 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-foreground">
                      {selectedEvent.message}
                    </pre>
                  </div>
                </>
              )}
            </div>
          </ScrollArea>
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-0.5 px-2 pt-1.5 pr-3 pb-5 text-xs leading-5">
            {events.length === 0 && (
              <p className="px-1.5 py-2 text-muted-foreground">
                {totalCount === 0 ? '暂无事件。' : '没有匹配的事件记录。'}
              </p>
            )}
            {events.map((event) => {
              const expanded = expandedEventId === event.id;
              return (
                <button
                  key={event.id}
                  type="button"
                  onClick={() => onToggleExpand(event.id)}
                  title={expanded ? '点击收起' : `${event.message}（点击展开全文）`}
                  className={cn(
                    'flex w-full items-start gap-2 rounded-[var(--radius-sm)] border border-transparent px-1.5 py-0.5 text-left transition-none outline-none hover:bg-surface-hover focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                    expanded && 'border-surface-selected-border bg-surface-selected hover:bg-surface-selected',
                  )}
                >
                  <span className="shrink-0 font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums">
                    {formatEntryClock(event.createdAt)}
                  </span>
                  <span
                    className={cn(
                      'w-10 shrink-0 text-[length:var(--font-size-micro)] font-medium',
                      actorClass[event.actor],
                    )}
                  >
                    {actorText[event.actor] ?? event.actor}
                  </span>
                  <span className={cn('min-w-0 flex-1', expanded ? 'break-all whitespace-pre-wrap' : 'truncate')}>
                    {expanded ? event.message : formatEventSummary(event.message)}
                  </span>
                </button>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}

export function SnapshotInspectorPanel({
  loading,
  running,
  snapshot,
  onRefresh,
}: {
  loading: boolean;
  running: boolean;
  snapshot?: SnapshotResult;
  onRefresh: () => void;
}) {
  return (
    <ScrollArea className="h-full">
      <div className="px-3 py-2">
        {loading && (
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner /> 正在读取可访问性树…
          </span>
        )}
        {!loading && !snapshot && (
          <div className="flex flex-col items-start gap-2 py-2">
            <p className="text-xs text-muted-foreground">读取当前页面的可访问性节点树，便于检查 Agent 感知结构。</p>
            <Button size="xs" variant="outline" disabled={!running} onClick={onRefresh}>
              <Icon name="RotateClockwise" className="size-3.5" />
              读取当前页面快照
            </Button>
          </div>
        )}
        {!loading && snapshot && (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-muted-foreground">
              {snapshot.title} · {snapshot.nodes.length} 个节点
            </p>
            <AxTree nodes={snapshot.nodes} />
          </div>
        )}
      </div>
    </ScrollArea>
  );
}
