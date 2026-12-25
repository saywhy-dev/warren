import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { formatLocalTime } from '@/lib/format';
import { cn, copyText, isImeEvent } from '@/lib/utils';
import { cardSurfaceClass } from '@/theme/surface';
import type {
  AxNode,
  ConsoleEntry,
  CookieSummary,
  EventRecord,
  NetAction,
  NetHit,
  NetRule,
  NetworkEntry,
  SnapshotResult,
} from '@shared/types';

/** 扩展展示用网络明细结构（兼容现有 NetworkEntry，可选携带脱敏后的头部与摘要）。 */
export interface NetworkEntryDetail extends NetworkEntry {
  durationMs?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestSummary?: string;
  responseSummary?: string;
}

export const REDACTED_VALUE = '[REDACTED]';

const SENSITIVE_HEADER_PATTERN =
  /(?:^|[-_])(?:authorization|proxy-authorization|cookie|set-cookie|token|api[-_]?key|secret|password|passwd|credential|session)(?:$|[-_])|x-auth|bearer|csrf|xsrf/i;

export function isSensitiveHeaderName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  return SENSITIVE_HEADER_PATTERN.test(normalized) || /(token|key|secret|cookie|auth)/i.test(normalized);
}

export function redactHeaderValue(name: string, value: string): string {
  return isSensitiveHeaderName(name) ? REDACTED_VALUE : value;
}

export function redactHeaders(
  headers?: Record<string, string>,
): Array<{ name: string; value: string; redacted: boolean }> {
  if (!headers) return [];
  return Object.entries(headers).map(([name, value]) => {
    const redacted = isSensitiveHeaderName(name);
    return { name, value: redacted ? REDACTED_VALUE : value, redacted };
  });
}

const actorClass: Record<string, string> = {
  agent: 'text-accent-text',
  human: 'text-success-text',
  system: 'text-muted-foreground',
};

const actorDotClass: Record<string, string> = {
  agent: 'bg-accent-seed',
  human: 'bg-success',
  system: 'bg-subtle-foreground',
};

const actorBadgeVariant: Record<string, 'info' | 'success' | 'secondary'> = {
  agent: 'info',
  human: 'success',
  system: 'secondary',
};

const actorText: Record<string, string> = {
  agent: 'Agent',
  human: '人工',
  system: '系统',
};

function formatEventSummary(message: string): string {
  const trimmed = message.trim();
  const gotoMatch = trimmed.match(/^human\s+goto\s+(\S+)(?:\s+on\s+\S+)?$/i);
  if (gotoMatch) return `访问 ${gotoMatch[1]}`;
  if (trimmed.includes('设置更新')) {
    const themeMatch = trimmed.match(/"theme"\s*:\s*"(dark|light|system)"/);
    if (themeMatch) {
      const label = themeMatch[1] === 'dark' ? '深色' : themeMatch[1] === 'light' ? '浅色' : '跟随系统';
      return `切换外观主题为「${label}」`;
    }
    const dockMatch = trimmed.match(/"devToolsDock"\s*:\s*"(right|bottom|detach)"/);
    if (dockMatch) {
      const dockLabel = dockMatch[1] === 'bottom' ? '底部停靠' : dockMatch[1] === 'detach' ? '独立窗口' : '右侧停靠';
      return `切换 DevTools 为${dockLabel}`;
    }
    return '更新应用设置';
  }
  const humanAcquire = trimmed.match(/^human\s+acquired\s+(\S+)/i);
  if (humanAcquire) return `人工接管环境 ${humanAcquire[1]}`;
  const humanRelease = trimmed.match(/^human\s+released\s+(\S+)/i);
  if (humanRelease) return `人工交还环境 ${humanRelease[1]}`;
  const agentAcquire = trimmed.match(/^agent\s+acquired\s+(\S+)(?:\s+\(([^)]+)\))?/i);
  if (agentAcquire) return `Agent 接管 ${agentAcquire[1]}${agentAcquire[2] ? `（${agentAcquire[2]}）` : ''}`;
  const agentRelease = trimmed.match(/^agent\s+released\s+(\S+)/i);
  if (agentRelease) return `Agent 释放 ${agentRelease[1]}`;
  const envState = trimmed.match(/^environment\s+(\S+)\s+(started|stopped|created|removed|hibernated|woken)$/i);
  if (envState) {
    const verbMap: Record<string, string> = {
      started: '已启动',
      stopped: '已停止',
      created: '已新建',
      removed: '已删除',
      hibernated: '已休眠',
      woken: '已唤醒',
    };
    return `环境 ${envState[1]} ${verbMap[envState[2]!.toLowerCase()] ?? envState[2]}`;
  }
  const pluginState = trimmed.match(/^plugin\s+(\S+)\s+(enabled|disabled|reloaded|installed|uninstalled|updated)/i);
  if (pluginState) {
    const verbMap: Record<string, string> = {
      enabled: '已启用',
      disabled: '已停用',
      reloaded: '已重载',
      installed: '已安装',
      uninstalled: '已卸载',
      updated: '已更新',
    };
    return `插件 ${pluginState[1]} ${verbMap[pluginState[2]!.toLowerCase()] ?? pluginState[2]}`;
  }
  if (/^core\s+ready\s+on\s+pid\s+\d+/i.test(trimmed)) return '核心服务已就绪';
  if (trimmed.includes('confirm 层')) {
    return trimmed.replace(/（confirm 层[^）]*）/g, '（需在设置页授权）').replace(/confirm 层/g, '受控权限');
  }
  return trimmed;
}

const consoleLevelClass: Record<string, string> = {
  error: 'text-danger-text',
  warn: 'text-warning-text',
  warning: 'text-warning-text',
  info: 'text-muted-foreground',
  log: 'text-muted-foreground',
  debug: 'text-muted-foreground/70',
};

type ConsoleLevelFilter = 'all' | 'error' | 'warn' | 'log';

function classifyConsoleLevel(level: string): Exclude<ConsoleLevelFilter, 'all'> {
  const normalized = level.trim().toLowerCase();
  if (normalized === 'error') return 'error';
  if (normalized === 'warn' || normalized === 'warning') return 'warn';
  return 'log';
}

function formatEntryClock(iso: string): string {
  return formatLocalTime(iso) || '--:--:--';
}

function statusClass(status: number): string {
  if (status === 0 || status >= 500) return 'text-danger-text';
  if (status >= 400) return 'text-warning-text';
  if (status >= 300) return 'text-accent-text';
  if (status >= 200) return 'text-success-text';
  return 'text-muted-foreground';
}

function statusBadgeVariant(status: number): 'destructive' | 'warning' | 'info' | 'success' | 'secondary' {
  if (status === 0 || status >= 500) return 'destructive';
  if (status >= 400) return 'warning';
  if (status >= 300) return 'info';
  if (status >= 200) return 'success';
  return 'secondary';
}

function splitUrl(rawUrl: string): { path: string; host: string } {
  try {
    const parsed = new URL(rawUrl);
    return { path: `${parsed.pathname}${parsed.search}` || '/', host: parsed.host };
  } catch {
    return { path: rawUrl, host: '' };
  }
}

function AxTree({ nodes }: { nodes: AxNode[] }) {
  return (
    <div className="flex flex-col gap-0.5 font-mono text-xs">
      {nodes.map((node, index) => (
        <div key={`${node.backendNodeId ?? index}`} className="flex gap-2">
          <span className="shrink-0 text-muted-foreground">{node.role}</span>
          <span className="truncate">{node.name || node.value || ''}</span>
        </div>
      ))}
    </div>
  );
}

/** 规则动作的中文短名。列表最窄只有 260px，长英文串会把匹配串挤没。 */
function actionLabel(action: NetAction): string {
  switch (action.type) {
    case 'mock':
      return `mock ${action.status}`;
    case 'block':
      return '阻断';
    case 'redirect':
      return `跳转 ${action.to}`;
    case 'delay':
      return `延迟 ${action.ms}ms`;
    case 'setRequestHeaders':
      return `改请求头 ${Object.keys(action.headers).join(',')}`;
    case 'setResponseHeaders':
      return `改响应头 ${Object.keys(action.headers).join(',')}`;
    case 'passthrough':
      return '放行（临时）';
  }
}

function HeaderSection({ title, headers }: { title: string; headers?: Record<string, string> }) {
  const rows = redactHeaders(headers);
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-muted-foreground">{title}</span>
        {rows.some((row) => row.redacted) && <span className="text-[10px] text-warning-text">敏感头已自动脱敏</span>}
      </div>
      <div className="overflow-hidden rounded-[var(--radius-sm)] border border-border bg-control font-mono text-[11px]">
        {rows.map((row) => (
          <div
            key={row.name}
            data-slot="network-header-row"
            className="flex items-start gap-2 border-b border-border/60 px-2 py-1 last:border-b-0"
          >
            <span className="w-36 shrink-0 break-all text-muted-foreground">{row.name}</span>
            {row.redacted ? (
              <span data-slot="network-header-redacted" className="min-w-0 flex-1 font-medium text-warning-text">
                {REDACTED_VALUE}
              </span>
            ) : (
              <span className="min-w-0 flex-1 break-all text-foreground">{row.value}</span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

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
            <button
              key={value}
              type="button"
              onClick={() => onActorFilterChange(value)}
              className={cn(
                'rounded-[var(--radius-sm)] border px-2 py-0.5 text-[length:var(--font-size-micro)] transition-none outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                actorFilter === value
                  ? 'border-surface-selected-border bg-surface-tab-selected font-medium text-foreground'
                  : 'border-transparent text-muted-foreground hover:bg-control-hover hover:text-foreground',
              )}
            >
              {label}
            </button>
          ))}
          {onToggleOnlyCurrentEnv && (
            <button
              type="button"
              aria-pressed={onlyCurrentEnv}
              onClick={onToggleOnlyCurrentEnv}
              className={cn(
                'rounded-[var(--radius-sm)] border px-2 py-0.5 text-[length:var(--font-size-micro)] transition-none outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                onlyCurrentEnv
                  ? 'border-surface-selected-border bg-surface-tab-selected font-medium text-foreground'
                  : 'border-border text-muted-foreground hover:bg-control-hover hover:text-foreground',
              )}
            >
              仅当前环境
            </button>
          )}
        </div>
        <div className={cn('relative flex items-center', wide ? 'w-60 max-w-[40%] shrink-0' : 'w-full')}>
          <Icon name="Search" className="pointer-events-none absolute left-2 size-3 text-subtle-foreground" />
          <input
            type="text"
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
            className="h-6 w-full rounded-[var(--radius-sm)] border border-border-strong bg-control pr-2 pl-6 text-[length:var(--font-size-micro)] text-foreground outline-none placeholder:text-subtle-foreground focus:border-focus"
          />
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

export function ConsoleInspectorPanel({ entries, wide = false }: { entries: ConsoleEntry[]; wide?: boolean }) {
  const [query, setQuery] = useState('');
  const [levelFilter, setLevelFilter] = useState<ConsoleLevelFilter>('all');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const recentItems = useMemo(
    () =>
      entries
        .slice(-120)
        .reverse()
        .map((entry, index) => ({
          key: entry.id !== undefined ? `id:${entry.id}` : `${entry.at}:${entry.level}:${index}`,
          category: classifyConsoleLevel(entry.level),
          entry,
        })),
    [entries],
  );

  const counts = useMemo(() => {
    let error = 0;
    let warn = 0;
    let log = 0;
    for (const item of recentItems) {
      if (item.category === 'error') error += 1;
      else if (item.category === 'warn') warn += 1;
      else log += 1;
    }
    return { all: recentItems.length, error, warn, log };
  }, [recentItems]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return recentItems.filter(({ category, entry }) => {
      if (levelFilter !== 'all' && category !== levelFilter) return false;
      if (!q) return true;
      return (
        entry.message.toLowerCase().includes(q) ||
        entry.source.toLowerCase().includes(q) ||
        entry.level.toLowerCase().includes(q)
      );
    });
  }, [recentItems, levelFilter, query]);

  const hasActiveFilter = query.trim().length > 0 || levelFilter !== 'all';
  const clearFilters = () => {
    setQuery('');
    setLevelFilter('all');
  };

  return (
    <div data-slot="console-inspector-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        className={cn(
          'flex shrink-0 gap-1.5 border-b border-border/60 px-2.5 py-1.5',
          wide ? 'flex-row items-center justify-between gap-2' : 'flex-col',
        )}
      >
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ['all', `全部 ${counts.all}`, 'console-filter-all'],
              ['error', `错误 ${counts.error}`, 'console-filter-error'],
              ['warn', `警告 ${counts.warn}`, 'console-filter-warn'],
              ['log', `日志 ${counts.log}`, 'console-filter-log'],
            ] as const
          ).map(([mode, label, slot]) => {
            const active = levelFilter === mode;
            const highlightError = mode === 'error' && counts.error > 0;
            const highlightWarn = mode === 'warn' && counts.warn > 0;
            return (
              <button
                key={mode}
                type="button"
                data-slot={slot}
                aria-pressed={active}
                onClick={() => setLevelFilter(mode)}
                className={cn(
                  'rounded-[var(--radius-sm)] border px-2 py-0.5 text-[length:var(--font-size-micro)] tabular-nums transition-none outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                  active
                    ? 'border-surface-selected-border bg-surface-tab-selected font-medium text-foreground'
                    : 'border-transparent text-muted-foreground hover:bg-control-hover hover:text-foreground',
                  highlightError && !active && 'text-danger-text',
                  highlightWarn && !active && 'text-warning-text',
                )}
              >
                {label}
              </button>
            );
          })}
          {hasActiveFilter && (
            <Button
              size="xs"
              variant="ghost"
              data-slot="console-clear-filter"
              onClick={clearFilters}
              className="h-5 px-1.5 text-[length:var(--font-size-micro)] text-muted-foreground hover:text-foreground"
            >
              <Icon name="X" className="size-3" />
              清空过滤
            </Button>
          )}
        </div>

        <div className={cn('relative flex items-center', wide ? 'w-60 max-w-[40%] shrink-0' : 'w-full')}>
          <Icon name="Search" className="pointer-events-none absolute left-2 size-3 text-subtle-foreground" />
          <input
            type="text"
            value={query}
            data-slot="console-filter-input"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeEvent(event)) return;
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery('');
              }
            }}
            placeholder="搜索日志内容或来源…"
            aria-label="筛选控制台日志"
            className="h-6 w-full rounded-[var(--radius-sm)] border border-border-strong bg-control pr-6 pl-6 text-[length:var(--font-size-micro)] text-foreground outline-none placeholder:text-subtle-foreground focus:border-focus"
          />
          {query && (
            <button
              type="button"
              aria-label="清空控制台搜索"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-1.5 flex size-4 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <Icon name="X" className="size-3" />
            </button>
          )}
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-0.5 px-2.5 py-2 font-mono text-xs">
          {filteredItems.length === 0 && (
            <div className="flex items-center gap-2 px-1 py-1 font-sans text-muted-foreground">
              <span>{recentItems.length === 0 ? '还没有 console 输出。' : '没有匹配的控制台日志。'}</span>
              {hasActiveFilter && (
                <Button size="xs" variant="outline" onClick={clearFilters}>
                  重置筛选
                </Button>
              )}
            </div>
          )}
          {filteredItems.map(({ key, entry }) => {
            const expanded = expandedKey === key;
            const sourceText = entry.source ? (entry.line > 0 ? `${entry.source}:${entry.line}` : entry.source) : '';
            return (
              <button
                key={key}
                type="button"
                data-slot="console-row"
                data-level={entry.level}
                data-expanded={expanded ? 'true' : 'false'}
                aria-expanded={expanded}
                title={expanded ? '点击收起' : `${entry.message}（点击展开全文）`}
                onClick={() => setExpandedKey((prev) => (prev === key ? null : key))}
                className={cn(
                  'flex w-full items-start gap-2 rounded-[var(--radius-sm)] border border-transparent px-1.5 py-0.5 text-left transition-none outline-none hover:bg-surface-hover focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                  expanded && 'border-surface-selected-border bg-surface-selected hover:bg-surface-selected',
                )}
              >
                <span data-slot="console-row-time" className="shrink-0 text-muted-foreground tabular-nums">
                  {formatEntryClock(entry.at)}
                </span>
                <span className={cn('w-10 shrink-0', consoleLevelClass[entry.level] ?? 'text-muted-foreground')}>
                  {entry.level}
                </span>
                <span
                  data-slot="console-row-message"
                  className={cn(
                    'min-w-0 flex-1 text-foreground',
                    expanded ? 'break-all whitespace-pre-wrap' : 'truncate',
                  )}
                >
                  {entry.message}
                </span>
                {sourceText && (
                  <span className="max-w-[160px] shrink-0 truncate text-[11px] text-muted-foreground">
                    {sourceText}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </ScrollArea>
    </div>
  );
}

type NetworkFilterMode = 'all' | 'errors' | 'xhr';

export function NetworkInspectorPanel({
  entries,
  wide = false,
  onOpenRules,
}: {
  entries: NetworkEntryDetail[];
  wide?: boolean;
  onOpenRules?: () => void;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<NetworkFilterMode>('all');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const copyTimerRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopyNetworkUrl = (targetUrl: string) => {
    void copyText(targetUrl).then((ok) => {
      if (!ok) {
        toast.error('复制请求 URL 失败');
        return;
      }
      setCopiedUrl(targetUrl);
      toast.success('已复制请求 URL');
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedUrl(null);
        copyTimerRef.current = 0;
      }, 1500);
    });
  };

  const recentEntries = useMemo(
    () =>
      entries
        .slice(-120)
        .reverse()
        .map((entry, index) => ({
          key: entry.id !== undefined ? `id:${entry.id}` : `${entry.at}:${entry.method}:${entry.url}:${index}`,
          entry,
        })),
    [entries],
  );

  const counts = useMemo(() => {
    let errors = 0;
    let xhr = 0;
    for (const item of recentEntries) {
      if (item.entry.status === 0 || item.entry.status >= 400) errors += 1;
      const type = item.entry.resourceType.toLowerCase();
      if (type === 'xhr' || type === 'fetch') xhr += 1;
    }
    return { all: recentEntries.length, errors, xhr };
  }, [recentEntries]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return recentEntries.filter(({ entry }) => {
      if (filter === 'errors' && entry.status > 0 && entry.status < 400) return false;
      if (filter === 'xhr') {
        const type = entry.resourceType.toLowerCase();
        if (type !== 'xhr' && type !== 'fetch') return false;
      }
      if (!q) return true;
      const statusText = entry.status ? String(entry.status) : 'err';
      return (
        entry.url.toLowerCase().includes(q) ||
        entry.method.toLowerCase().includes(q) ||
        statusText.includes(q) ||
        entry.resourceType.toLowerCase().includes(q) ||
        (entry.error?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [recentEntries, filter, query]);

  const activeItem = wide
    ? (filteredItems.find((item) => item.key === selectedKey) ?? filteredItems[0])
    : filteredItems.find((item) => item.key === selectedKey);

  const activeEntry = activeItem?.entry;
  const hasRichDetail = Boolean(
    activeEntry &&
    ((activeEntry.requestHeaders && Object.keys(activeEntry.requestHeaders).length > 0) ||
      (activeEntry.responseHeaders && Object.keys(activeEntry.responseHeaders).length > 0) ||
      activeEntry.requestSummary ||
      activeEntry.responseSummary),
  );

  return (
    <div
      data-slot="network-inspector-panel"
      data-layout={wide ? 'master-detail' : 'compact'}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div
        className={cn(
          'flex shrink-0 gap-1.5 border-b border-border/60 px-2.5 py-1.5',
          wide ? 'flex-row items-center justify-between gap-2' : 'flex-col',
        )}
      >
        <div className={cn('relative flex items-center', wide ? 'w-64 max-w-[40%] shrink-0' : 'w-full')}>
          <Icon name="Search" className="pointer-events-none absolute left-2 size-3 text-subtle-foreground" />
          <input
            type="text"
            value={query}
            data-slot="network-filter-input"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeEvent(event)) return;
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery('');
              }
            }}
            placeholder="搜索路径、方法或状态码…"
            aria-label="筛选网络请求"
            className="h-6 w-full rounded-[var(--radius-sm)] border border-border-strong bg-control pr-2 pl-6 text-[length:var(--font-size-micro)] text-foreground outline-none placeholder:text-subtle-foreground focus:border-focus"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ['all', `全部 ${counts.all}`, 'network-filter-all'],
              ['errors', `4xx/5xx ${counts.errors}`, 'network-filter-errors'],
              ['xhr', `XHR/Fetch ${counts.xhr}`, 'network-filter-xhr'],
            ] as const
          ).map(([mode, label, slot]) => {
            const active = filter === mode;
            const highlightError = mode === 'errors' && counts.errors > 0;
            return (
              <button
                key={mode}
                type="button"
                data-slot={slot}
                aria-pressed={active}
                onClick={() => setFilter(mode)}
                className={cn(
                  'rounded-[var(--radius-sm)] border px-2 py-0.5 text-[length:var(--font-size-micro)] tabular-nums transition-none outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                  active
                    ? 'border-surface-selected-border bg-surface-tab-selected font-medium text-foreground'
                    : 'border-transparent text-muted-foreground hover:bg-control-hover hover:text-foreground',
                  highlightError && !active && 'text-danger-text',
                )}
              >
                {label}
              </button>
            );
          })}
          {wide && (
            <span className="ml-1 hidden text-[length:var(--font-size-micro)] text-subtle-foreground tabular-nums xl:inline">
              显示 {filteredItems.length} / {counts.all} 条
            </span>
          )}
        </div>
      </div>

      {wide ? (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <ScrollArea
            data-slot="network-master-list"
            className="w-[46%] min-w-[260px] max-w-[560px] shrink-0 border-r border-border"
          >
            <div className="flex flex-col gap-0.5 px-2 py-1.5 font-mono text-xs">
              {filteredItems.length === 0 && (
                <p className="px-1.5 py-2 font-sans text-muted-foreground">
                  {recentEntries.length === 0 ? '还没有网络请求。' : '没有匹配的网络请求。'}
                </p>
              )}
              {filteredItems.map(({ key, entry }) => {
                const { path, host } = splitUrl(entry.url);
                const selected = activeItem?.key === key;
                return (
                  <button
                    key={key}
                    type="button"
                    data-slot="network-row"
                    data-selected={selected ? 'true' : 'false'}
                    onClick={() => setSelectedKey(key)}
                    title={entry.url}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-[var(--radius-sm)] border border-transparent px-2 py-1 text-left transition-none outline-none hover:bg-surface-hover focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                      selected && 'border-surface-selected-border bg-surface-selected hover:bg-surface-selected',
                    )}
                  >
                    <span className={cn('w-8 shrink-0 font-semibold tabular-nums', statusClass(entry.status))}>
                      {entry.status || 'ERR'}
                    </span>
                    <span className="w-11 shrink-0 text-[11px] font-medium text-muted-foreground">{entry.method}</span>
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {path}
                      {host && <span className="ml-1.5 text-[10px] text-subtle-foreground">{host}</span>}
                    </span>
                    <span className="shrink-0 text-[10px] text-subtle-foreground tabular-nums">
                      {entry.durationMs !== undefined
                        ? `${Math.round(entry.durationMs)}ms`
                        : formatEntryClock(entry.at)}
                    </span>
                  </button>
                );
              })}
            </div>
          </ScrollArea>

          <ScrollArea data-slot="network-detail-pane" className="min-w-0 flex-1">
            <div className="flex flex-col gap-3 p-3 text-xs">
              {!activeEntry ? (
                <p className="text-muted-foreground">选择一条网络请求以查看状态、URL 与脱敏详情。</p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={statusBadgeVariant(activeEntry.status)} className="font-mono tabular-nums">
                      {activeEntry.status || 'ERR'}
                    </Badge>
                    <span className="font-mono font-medium text-foreground">{activeEntry.method}</span>
                    <Badge variant="secondary">{activeEntry.resourceType || 'other'}</Badge>
                    <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                      {activeEntry.durationMs !== undefined ? `${Math.round(activeEntry.durationMs)}ms` : '未记录耗时'}
                    </span>
                    <span className="font-mono text-[11px] text-subtle-foreground tabular-nums">
                      {formatEntryClock(activeEntry.at)}
                    </span>
                    <div className="ml-auto flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        data-slot="network-copy-url"
                        onClick={() => handleCopyNetworkUrl(activeEntry.url)}
                      >
                        <Icon
                          name={copiedUrl === activeEntry.url ? 'Check' : 'Copy'}
                          className={cn('size-3', copiedUrl === activeEntry.url && 'text-[var(--success)]')}
                        />
                        {copiedUrl === activeEntry.url ? '已复制' : '复制 URL'}
                      </Button>
                      {onOpenRules && (
                        <Button size="xs" variant="outline" data-slot="network-open-rules" onClick={onOpenRules}>
                          <Icon name="Sliders" className="size-3" />
                          拦截规则
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-muted-foreground">请求地址</span>
                    <div className="rounded-[var(--radius-sm)] border border-border bg-control px-2.5 py-1.5 font-mono text-[11px] break-all select-all text-foreground">
                      {activeEntry.url}
                    </div>
                  </div>

                  {activeEntry.error && (
                    <div className="rounded-[var(--radius-sm)] border border-danger-border bg-danger-soft px-2.5 py-1.5 font-mono text-[11px] text-danger-text">
                      网络错误：{activeEntry.error}
                    </div>
                  )}

                  <HeaderSection title="请求头" headers={activeEntry.requestHeaders} />
                  <HeaderSection title="响应头" headers={activeEntry.responseHeaders} />

                  {activeEntry.requestSummary && (
                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] font-medium text-muted-foreground">请求摘要</span>
                      <pre className="m-0 rounded-[var(--radius-sm)] border border-border bg-control px-2.5 py-1.5 font-mono text-[11px] break-all whitespace-pre-wrap text-foreground">
                        {activeEntry.requestSummary}
                      </pre>
                    </div>
                  )}

                  {activeEntry.responseSummary && (
                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] font-medium text-muted-foreground">响应摘要</span>
                      <pre className="m-0 rounded-[var(--radius-sm)] border border-border bg-control px-2.5 py-1.5 font-mono text-[11px] break-all whitespace-pre-wrap text-foreground">
                        {activeEntry.responseSummary}
                      </pre>
                    </div>
                  )}

                  {!hasRichDetail && (
                    <p className="rounded-[var(--radius-sm)] border border-border/70 bg-sheet-inset px-2.5 py-2 text-[length:var(--font-size-micro)] leading-relaxed text-muted-foreground">
                      当前遥测仅采集状态码、方法、URL、资源类型与网络错误码；认证头（Authorization / Cookie / Set-Cookie
                      / X-API-Key 等）与正文默认不输出明文。
                    </p>
                  )}
                </>
              )}
            </div>
          </ScrollArea>
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-0.5 px-2 py-1.5 font-mono text-xs">
            {filteredItems.length === 0 && (
              <p className="px-1.5 py-2 font-sans text-muted-foreground">
                {recentEntries.length === 0 ? '还没有网络请求。' : '没有匹配的网络请求。'}
              </p>
            )}
            {filteredItems.map(({ key, entry }) => {
              const expanded = selectedKey === key;
              return (
                <div key={key} className="flex flex-col">
                  <button
                    type="button"
                    data-slot="network-row"
                    data-selected={expanded ? 'true' : 'false'}
                    onClick={() => setSelectedKey((prev) => (prev === key ? null : key))}
                    className={cn(
                      'flex w-full items-center gap-1.5 rounded-[var(--radius-sm)] border border-transparent px-1.5 py-0.5 text-left transition-none outline-none hover:bg-surface-hover focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                      expanded && 'border-surface-selected-border bg-surface-selected hover:bg-surface-selected',
                    )}
                  >
                    <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                      {formatEntryClock(entry.at)}
                    </span>
                    <span className={cn('w-8 shrink-0 font-semibold tabular-nums', statusClass(entry.status))}>
                      {entry.status || 'ERR'}
                    </span>
                    <span className="w-10 shrink-0 text-[11px] text-muted-foreground">{entry.method}</span>
                    <span className="min-w-0 flex-1 truncate">{entry.url}</span>
                  </button>
                  {expanded && (
                    <div className="mx-1.5 my-1 flex flex-col gap-2 rounded-[var(--radius-sm)] border border-border bg-sheet-inset p-2 font-sans text-[11px]">
                      <div className="break-all font-mono text-foreground">{entry.url}</div>
                      {entry.error && <div className="font-mono text-danger-text">{entry.error}</div>}
                      <HeaderSection title="请求头" headers={entry.requestHeaders} />
                      <HeaderSection title="响应头" headers={entry.responseHeaders} />
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          size="xs"
                          variant="outline"
                          data-slot="network-copy-url"
                          onClick={() => handleCopyNetworkUrl(entry.url)}
                        >
                          <Icon
                            name={copiedUrl === entry.url ? 'Check' : 'Copy'}
                            className={cn('size-3', copiedUrl === entry.url && 'text-[var(--success)]')}
                          />
                          {copiedUrl === entry.url ? '已复制' : '复制 URL'}
                        </Button>
                        {onOpenRules && (
                          <Button size="xs" variant="outline" onClick={onOpenRules}>
                            <Icon name="Sliders" className="size-3" />
                            查看拦截规则
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}

/**
 * 「规则」页：人看得见的规则表 + 命中记录。
 *
 * 这是相对 CDP Fetch 的核心优势——拦截规则不是 agent 的暗箱，人也能看、能关。
 */
export function NetRulesPanel({
  rules,
  hits,
  onToggle,
}: {
  rules: NetRule[];
  hits: NetHit[];
  onToggle: (ruleId: string, enabled: boolean) => void;
}) {
  const [copiedCommand, setCopiedCommand] = useState(false);
  const copyTimerRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopyCommand = () => {
    void copyText('warren net rule add').then((ok) => {
      if (!ok) {
        toast.error('复制命令失败');
        return;
      }
      setCopiedCommand(true);
      toast.success('已复制命令');
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedCommand(false);
        copyTimerRef.current = 0;
      }, 1500);
    });
  };

  const hitsOf = (ruleId: string) => hits.filter((hit) => hit.ruleId === ruleId).length;
  return (
    <div className="flex flex-col gap-2 px-3 py-2 text-xs">
      {rules.length === 0 && (
        <div className={cn(cardSurfaceClass, 'flex flex-col gap-2 py-2.5')}>
          <span className="font-medium text-foreground">还没有请求拦截规则</span>
          <p className="text-[length:var(--font-size-micro)] leading-relaxed text-muted-foreground">
            可通过 CLI 为当前环境添加 Mock、阻断或改头规则，或在全局「代理」页使用 Whistle 图形化配置。
          </p>
          <button
            type="button"
            data-slot="net-rule-copy-cmd"
            onClick={handleCopyCommand}
            title="点击复制命令"
            className="inline-flex items-center gap-1.5 self-start rounded-[var(--radius-sm)] border border-border bg-[var(--input-fill)] px-2 py-1 font-mono text-[length:var(--font-size-micro)] text-foreground transition-colors hover:bg-surface-hover"
          >
            <span>warren net rule add</span>
            <Icon
              name={copiedCommand ? 'Check' : 'Copy'}
              className={cn('size-3', copiedCommand ? 'text-[var(--success)]' : 'text-subtle-foreground')}
            />
          </button>
        </div>
      )}
      {rules.map((rule) => (
        <div key={rule.id} className="flex items-start gap-2" data-slot="net-rule">
          <Switch
            checked={rule.enabled}
            onCheckedChange={(checked) => onToggle(rule.id, checked)}
            aria-label={`${rule.enabled ? '关闭' : '启用'}规则 ${rule.id}`}
            className="mt-0.5"
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-mono">{rule.match.url}</span>
              <Badge variant="outline" className="shrink-0">
                {actionLabel(rule.action)}
              </Badge>
            </div>
            <div className="truncate font-mono text-muted-foreground">
              {rule.id.slice(0, 8)} · {rule.match.method ?? '*'} · 命中 {hitsOf(rule.id)}
              {/* 临时放行会自己消失，剩多久要写出来——不然「规则怎么没了」没法解释 */}
              {/* 倒计时本来就该每次轮询重算，渲染期读时钟是刻意的（没有 SSR，不存在水合不一致） */}
              {/* oxlint-disable-next-line react/purity */}
              {rule.expiresAt ? ` · 剩 ${Math.max(0, Math.round((rule.expiresAt - Date.now()) / 1000))}s` : ''}
            </div>
          </div>
        </div>
      ))}
      <div className="mt-1 flex flex-col gap-0.5 border-t border-border pt-2 font-mono">
        <p className="text-muted-foreground">命中记录（最近 {hits.length} 条）</p>
        {hits.slice(0, 40).map((hit, index) => (
          <div key={`${hit.at}-${index}`} data-slot="net-hit-row" className="flex gap-2">
            <span data-slot="net-hit-time" className="shrink-0 text-muted-foreground tabular-nums">
              {formatEntryClock(hit.at)}
            </span>
            <span className={cn('w-9 shrink-0', statusClass(hit.status))}>{hit.status || 'ERR'}</span>
            <span className="w-16 shrink-0 text-muted-foreground">{hit.action}</span>
            <span className="truncate">{hit.url}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function StorageInspectorPanel({ cookies, onRefresh }: { cookies?: CookieSummary[]; onRefresh?: () => void }) {
  return (
    <ScrollArea className="h-full">
      <div className="flex flex-col gap-0.5 px-3 py-2 font-mono text-xs">
        {onRefresh && (
          <div className="mb-1.5 flex items-center justify-between border-b border-border/60 pb-1.5 font-sans">
            <span className="text-[11px] text-muted-foreground">
              {cookies ? `共 ${cookies.length} 条 Cookie 元数据` : '正在读取…'}
            </span>
            <Button size="xs" variant="ghost" onClick={onRefresh}>
              <Icon name="RotateClockwise" className="size-3" />
              刷新
            </Button>
          </div>
        )}
        {!cookies && <p className="font-sans text-muted-foreground">正在读取…</p>}
        {cookies?.length === 0 && <p className="font-sans text-muted-foreground">这个环境还没有 cookie。</p>}
        {cookies?.map((cookie) => (
          <div key={`${cookie.domain}${cookie.path}${cookie.name}`} className="flex items-baseline gap-2">
            <span className="truncate">{cookie.name}</span>
            <span className="shrink-0 text-muted-foreground">
              {cookie.secure ? 'S' : '-'}
              {cookie.httpOnly ? 'H' : '-'}
            </span>
            <span className="truncate text-muted-foreground">{cookie.domain}</span>
            <span className="ml-auto shrink-0 text-muted-foreground">
              {cookie.session
                ? '会话'
                : cookie.expirationDate
                  ? new Date(cookie.expirationDate * 1000).toLocaleDateString()
                  : '—'}
            </span>
          </div>
        ))}
        {cookies && cookies.length > 0 && (
          <p className="mt-2 font-sans text-[length:var(--font-size-micro)] leading-relaxed text-muted-foreground">
            出于安全策略，此处仅展示 Cookie 名称、作用域与安全标志，不回传明文值（S = Secure，H = HttpOnly）。
          </p>
        )}
      </div>
    </ScrollArea>
  );
}
