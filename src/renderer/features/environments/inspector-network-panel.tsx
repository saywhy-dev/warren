import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button, IconButton } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn, copyText, isImeEvent } from '@/lib/utils';
import {
  HeaderSection,
  formatEntryClock,
  splitUrl,
  statusBadgeVariant,
  statusClass,
  type NetworkEntryDetail,
} from './inspector-shared';

type NetworkFilterMode = 'all' | 'errors' | 'xhr';

function hasRichNetworkDetail(entry?: NetworkEntryDetail): boolean {
  if (!entry) return false;
  return Boolean(
    (entry.requestHeaders && Object.keys(entry.requestHeaders).length > 0) ||
    (entry.responseHeaders && Object.keys(entry.responseHeaders).length > 0) ||
    entry.requestSummary ||
    entry.responseSummary,
  );
}

function NetworkDetailBody({
  activeEntry,
  copiedUrl,
  onCopyUrl,
  onOpenRules,
}: {
  activeEntry?: NetworkEntryDetail;
  copiedUrl: string | null;
  onCopyUrl: (url: string) => void;
  onOpenRules?: () => void;
}) {
  if (!activeEntry) {
    return <p className="text-muted-foreground">选择一条网络请求以查看状态、URL 与脱敏详情。</p>;
  }
  const hasRichDetail = hasRichNetworkDetail(activeEntry);
  return (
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
          <Button size="xs" variant="outline" data-slot="network-copy-url" onClick={() => onCopyUrl(activeEntry.url)}>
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
          当前遥测仅采集状态码、方法、URL、资源类型与网络错误码；认证头（Authorization / Cookie / Set-Cookie / X-API-Key
          等）与正文默认不输出明文。
        </p>
      )}
    </>
  );
}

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
          <Input
            size="sm"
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
            className="h-6 rounded-[var(--radius-sm)] pr-6 pl-6 text-[length:var(--font-size-micro)]"
          />
          {query && (
            <IconButton
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="清空网络搜索"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-1 -translate-y-1/2 rounded-full"
            >
              <Icon name="X" className="size-3" />
            </IconButton>
          )}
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
              <Button
                key={mode}
                type="button"
                size="xs"
                variant={active ? 'secondary' : 'ghost'}
                data-slot={slot}
                aria-pressed={active}
                onClick={() => setFilter(mode)}
                className={cn(
                  'h-6 px-2 text-[length:var(--font-size-micro)] tabular-nums',
                  active && 'border-surface-selected-border bg-surface-tab-selected font-medium text-foreground',
                  highlightError && !active && 'text-danger-text',
                )}
              >
                {label}
              </Button>
            );
          })}
          {entries.length > 120 ? (
            <span
              data-slot="network-truncated-hint"
              className="ml-1 text-[length:var(--font-size-micro)] text-warning-text tabular-nums"
            >
              显示最近 120 / 共 {entries.length} 条
            </span>
          ) : (
            wide && (
              <span className="ml-1 hidden text-[length:var(--font-size-micro)] text-subtle-foreground tabular-nums xl:inline">
                显示 {filteredItems.length} / {counts.all} 条
              </span>
            )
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
              <NetworkDetailBody
                activeEntry={activeEntry}
                copiedUrl={copiedUrl}
                onCopyUrl={handleCopyNetworkUrl}
                onOpenRules={onOpenRules}
              />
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
