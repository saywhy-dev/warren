import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn, copyText, isImeEvent } from '@/lib/utils';
import type { ConsoleEntry } from '@shared/types';
import { formatEntryClock } from './inspector-shared';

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

export function ConsoleInspectorPanel({ entries, wide = false }: { entries: ConsoleEntry[]; wide?: boolean }) {
  const [query, setQuery] = useState('');
  const [levelFilter, setLevelFilter] = useState<ConsoleLevelFilter>('all');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const consoleTruncated = entries.length > 120;
  const copyConsoleRow = (entry: ConsoleEntry) => {
    const src = entry.source ? (entry.line > 0 ? ` (${entry.source}:${entry.line})` : ` (${entry.source})`) : '';
    void copyText(`[${entry.level}] ${entry.message}${src}`).then((ok) => {
      if (ok) toast.success('已复制日志内容');
      else toast.error('复制日志内容失败');
    });
  };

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
          {consoleTruncated && (
            <span
              data-slot="console-truncated-hint"
              className="ml-1 text-[length:var(--font-size-micro)] text-warning-text tabular-nums"
            >
              显示最近 120 / 共 {entries.length} 条
            </span>
          )}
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
              <div key={key} className="group/console-row flex w-full items-start gap-1">
                <button
                  type="button"
                  data-slot="console-row"
                  data-level={entry.level}
                  data-expanded={expanded ? 'true' : 'false'}
                  aria-expanded={expanded}
                  title={expanded ? '点击收起' : `${entry.message}（点击展开全文）`}
                  onClick={() => setExpandedKey((prev) => (prev === key ? null : key))}
                  className={cn(
                    'flex min-w-0 flex-1 items-start gap-2 rounded-[var(--radius-sm)] border border-transparent px-1.5 py-0.5 text-left transition-none outline-none hover:bg-surface-hover focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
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
                <button
                  type="button"
                  data-slot="console-copy-row"
                  aria-label="复制此条日志"
                  title="复制此条日志"
                  onClick={() => copyConsoleRow(entry)}
                  className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-subtle-foreground opacity-60 outline-none hover:bg-surface-hover hover:text-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]"
                >
                  <Icon name="Copy" className="size-3" />
                </button>
              </div>
            );
          })}
        </div>
      </ScrollArea>
    </div>
  );
}
