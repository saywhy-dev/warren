import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@/components/icons';
import { EnvIdentityAvatar } from '@/components/identity-glyphs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { StatusDot, type StatusDotTone } from '@/components/ui/status-dot';
import { ownerLabel, statusLabel } from '@/lib/labels';
import { cn, isImeEvent } from '@/lib/utils';
import { redactProxyUrl, redactUrl } from '@shared/redact';
import type { Environment, EnvironmentThumbnailItem } from '@shared/types';

type FleetFilter = 'all' | 'running' | 'agent' | 'inactive';

const REFRESH_INTERVAL_MS = 8_000;

interface Props {
  environments: Environment[];
  selected?: string;
  onOpenEnvironment: (id: string) => void;
  onStart: (id: string) => void;
  onHibernate: (id: string) => void;
  onTakeover: (id: string) => void;
  onRelease: (id: string) => void;
  onClose: () => void;
}

function isAgentOperating(env: Environment): boolean {
  return env.status === 'running' && (env.owner === 'agent' || Boolean(env.agentSession?.active));
}

function isInactive(env: Environment): boolean {
  return env.status === 'dormant' || env.status === 'stopped' || env.status === 'error';
}

function envStatusTone(env: Environment): StatusDotTone {
  if (env.error || env.status === 'error') return 'error';
  if (isAgentOperating(env)) return 'info';
  if (env.status === 'running') return 'success';
  if (env.status === 'dormant' || env.status === 'starting') return 'warning';
  return 'idle';
}

function formatSafeDisplayUrl(env: Environment): string {
  const raw = env.currentUrl || env.startUrl || '';
  if (!raw) return '未打开页面';
  return redactUrl(raw);
}

/**
 * 实时巡检墙（⌘E）：
 * - 仅复用主进程 `captureThumbnails`（`wc.capturePage(undefined, { stayHidden: true })`）按需抓拍；
 * - 挂载即拉取一次，页面可见时每 8s 节流刷新；卸载时立即清理定时器并置取消标志，零后台抓拍泄露；
 * - 所有 URL 与代理展示均复用 `redactUrl` 脱敏凭据。
 */
export function EnvironmentFleetWall({
  environments,
  selected,
  onOpenEnvironment,
  onStart,
  onHibernate,
  onTakeover,
  onRelease,
  onClose,
}: Props) {
  const [filter, setFilter] = useState<FleetFilter>('all');
  const [query, setQuery] = useState('');
  const [thumbnails, setThumbnails] = useState<Record<string, EnvironmentThumbnailItem>>({});
  const [refreshing, setRefreshing] = useState(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const requestSeqRef = useRef(0);

  const runningEnvs = useMemo(() => environments.filter((env) => env.status === 'running'), [environments]);
  const agentActiveCount = useMemo(() => environments.filter(isAgentOperating).length, [environments]);
  const inactiveCount = useMemo(() => environments.filter(isInactive).length, [environments]);
  const runningIdsKey = useMemo(
    () =>
      runningEnvs
        .map((env) => env.id)
        .sort()
        .join(','),
    [runningEnvs],
  );
  const latestRunningIdsRef = useRef<string[]>(runningIdsKey ? runningIdsKey.split(',') : []);
  const pendingRefreshRef = useRef<{ ids: string[]; manual: boolean } | null>(null);
  const captureOnceRef = useRef<(ids: string[], options?: { manual?: boolean }) => Promise<void>>(async () => {});

  // 运行中集合收缩（停机/休眠/删除）时立即裁剪过期 dataUrl 缓存，避免内存滞留
  const [prevRunningIdsKey, setPrevRunningIdsKey] = useState(runningIdsKey);
  if (prevRunningIdsKey !== runningIdsKey) {
    setPrevRunningIdsKey(runningIdsKey);
    const activeSet = new Set(runningIdsKey ? runningIdsKey.split(',') : []);
    setThumbnails((prev) => {
      let changed = false;
      const next: Record<string, EnvironmentThumbnailItem> = {};
      for (const [id, item] of Object.entries(prev)) {
        if (activeSet.has(id)) next[id] = item;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingRefreshRef.current = null;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const ids = runningIdsKey ? runningIdsKey.split(',') : [];
    latestRunningIdsRef.current = ids;
    if (ids.length === 0) {
      pendingRefreshRef.current = null;
    }
  }, [runningIdsKey]);

  const takePendingRefresh = useCallback((): { ids: string[]; manual: boolean } | null => {
    const next = pendingRefreshRef.current;
    pendingRefreshRef.current = null;
    return next;
  }, []);

  const captureOnce = useCallback(
    async (ids: string[], options?: { manual?: boolean }) => {
      if (ids.length === 0 || !mountedRef.current) return;
      if (inFlightRef.current) {
        pendingRefreshRef.current = {
          ids,
          manual: Boolean(options?.manual) || Boolean(pendingRefreshRef.current?.manual),
        };
        return;
      }
      pendingRefreshRef.current = null;
      inFlightRef.current = true;
      const seq = ++requestSeqRef.current;
      if (options?.manual && mountedRef.current) setRefreshing(true);
      try {
        const items = await window.envApi.captureThumbnails(ids);
        if (!mountedRef.current || seq !== requestSeqRef.current || !Array.isArray(items)) return;
        const allowed = new Set(latestRunningIdsRef.current);
        setThumbnails((prev) => {
          const next: Record<string, EnvironmentThumbnailItem> = {};
          for (const [id, item] of Object.entries(prev)) {
            if (allowed.has(id)) next[id] = item;
          }
          for (const item of items) {
            if (!allowed.has(item.envId)) continue;
            // 瞬态抓拍失败且无新图时保留已有有效缩略图，避免卡片闪烁变空
            if (!item.dataUrl && item.error && next[item.envId]?.dataUrl) continue;
            next[item.envId] = item;
          }
          return next;
        });
      } catch (err) {
        console.warn('[fleet-wall] captureThumbnails failed:', err instanceof Error ? err.message : String(err));
      } finally {
        inFlightRef.current = false;
        const pending = takePendingRefresh();
        const activeSet = new Set(latestRunningIdsRef.current);
        const pendingIds = pending ? pending.ids.filter((id) => activeSet.has(id)) : [];
        if (mountedRef.current && pending && pendingIds.length > 0) {
          if (options?.manual && !pending.manual) setRefreshing(false);
          void captureOnceRef.current(pendingIds, { manual: pending.manual });
        } else if (options?.manual && mountedRef.current) {
          setRefreshing(false);
        }
      }
    },
    [takePendingRefresh],
  );

  useEffect(() => {
    captureOnceRef.current = captureOnce;
  }, [captureOnce]);

  useEffect(() => {
    let cancelled = false;
    const pull = () => {
      if (cancelled || document.hidden) return;
      const ids = runningIdsKey ? runningIdsKey.split(',') : [];
      if (ids.length === 0) return;
      void captureOnce(ids);
    };

    pull();
    const timer = window.setInterval(pull, REFRESH_INTERVAL_MS);
    const onVisibility = () => {
      if (!document.hidden) pull();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [runningIdsKey, captureOnce]);

  const handleManualRefresh = useCallback(async () => {
    const ids = runningIdsKey ? runningIdsKey.split(',') : [];
    await captureOnce(ids, { manual: true });
  }, [runningIdsKey, captureOnce]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return environments.filter((env) => {
      if (filter === 'running' && env.status !== 'running') return false;
      if (filter === 'agent' && !isAgentOperating(env)) return false;
      if (filter === 'inactive' && !isInactive(env)) return false;
      if (!q) return true;
      const safeProxy = redactProxyUrl(env.proxy);
      const safeUrl = env.currentUrl ? redactUrl(env.currentUrl) : '';
      return [env.id, env.name, safeProxy, env.title, safeUrl]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(q));
    });
  }, [environments, filter, query]);

  const filterChips: ReadonlyArray<{ id: FleetFilter; label: string; count: number }> = [
    { id: 'all', label: '全部', count: environments.length },
    { id: 'running', label: '运行中', count: runningEnvs.length },
    { id: 'agent', label: 'AI 活跃', count: agentActiveCount },
    { id: 'inactive', label: '休眠与停机', count: inactiveCount },
  ];

  return (
    <section
      data-slot="fleet-wall"
      aria-label="实时巡检墙"
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-canvas"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <Icon name="Desktop" className="size-4 text-foreground" />
            <h1 className="text-[15px] leading-5 font-semibold tracking-[-0.01em] text-foreground">实时巡检墙</h1>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="success" className="tabular-nums">
              {runningEnvs.length} 运行
            </Badge>
            <Badge variant="info" className="tabular-nums">
              {agentActiveCount} AI 活跃
            </Badge>
            <Badge variant="secondary" className="tabular-nums">
              {inactiveCount} 休眠/停机
            </Badge>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            data-slot="fleet-refresh-button"
            disabled={refreshing || runningEnvs.length === 0}
            onClick={() => void handleManualRefresh()}
          >
            <Icon name="Refresh" className={cn('size-3.5', refreshing && 'animate-spin')} />
            刷新画面
          </Button>
          <Button size="sm" variant="ghost" data-slot="fleet-back-button" onClick={onClose}>
            {environments.length === 0 ? '返回工作区' : '返回当前环境'}
          </Button>
        </div>
      </header>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-sheet-inset/50 px-4 py-2">
        <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="巡检筛选">
          {filterChips.map((chip) => {
            const active = filter === chip.id;
            return (
              <Button
                key={chip.id}
                size="xs"
                role="tab"
                aria-selected={active}
                variant={active ? 'secondary' : 'ghost'}
                data-slot={`fleet-filter-${chip.id}`}
                data-active={active ? 'true' : undefined}
                onClick={() => setFilter(chip.id)}
                className={cn('gap-1.5', active && 'border border-surface-selected-border bg-surface-selected')}
              >
                <span>{chip.label}</span>
                <span className="font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums">
                  {chip.count}
                </span>
              </Button>
            );
          })}
        </div>

        <div className="relative w-full max-w-[260px]">
          <Icon
            name="Search"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            size="sm"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeEvent(event)) return;
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery('');
              }
            }}
            placeholder="筛选环境名称、代理或 URL…"
            aria-label="筛选巡检环境"
            data-slot="fleet-search-input"
            className="pl-8 pr-7"
          />
          {query && (
            <button
              type="button"
              aria-label="清空巡检搜索"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-2 flex size-4 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <Icon name="X" className="size-3" />
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-4">
        {filtered.length === 0 ? (
          <Empty className="h-full border-0">
            <EmptyHeader>
              <EmptyMedia>
                <Icon name="Desktop" className="size-6 text-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle>{environments.length === 0 ? '还没有环境' : '没有符合条件的环境'}</EmptyTitle>
              <EmptyDescription>
                {environments.length === 0
                  ? '返回工作区并从左侧创建隔离环境后，可在此实时巡检所有画面。'
                  : '尝试调整筛选条件或搜索词。'}
              </EmptyDescription>
            </EmptyHeader>
            {environments.length === 0 ? (
              <Button size="sm" variant="outline" data-slot="fleet-empty-return" onClick={onClose}>
                <Icon name="ChevronLeft" className="size-3.5" />
                返回工作区
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                data-slot="fleet-empty-reset"
                onClick={() => {
                  setFilter('all');
                  setQuery('');
                }}
              >
                重置筛选
              </Button>
            )}
          </Empty>
        ) : (
          <div data-slot="fleet-grid" className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
            {filtered.map((env) => {
              const running = env.status === 'running';
              const agentActive = isAgentOperating(env);
              const humanTakenOver = running && env.owner === 'human';
              const thumb = thumbnails[env.id];
              const isSelected = env.id === selected;
              const safeUrl = formatSafeDisplayUrl(env);
              const safeProxy = redactProxyUrl(env.proxy) || '直连';

              return (
                <article
                  key={env.id}
                  data-slot="fleet-card"
                  data-env-id={env.id}
                  data-selected={isSelected ? 'true' : undefined}
                  className={cn(
                    'flex min-w-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border bg-sheet',
                    isSelected ? 'border-surface-selected-border ring-1 ring-surface-selected-border' : 'border-border',
                  )}
                >
                  <button
                    type="button"
                    data-slot="fleet-card-preview"
                    aria-label={`进入环境 ${env.name}`}
                    onClick={() => onOpenEnvironment(env.id)}
                    className="group relative aspect-[16/10] w-full cursor-pointer overflow-hidden border-b border-border bg-surface-recessed text-left outline-none focus-visible:[box-shadow:inset_0_0_0_1px_var(--border-focus)]"
                  >
                    {running && thumb?.dataUrl ? (
                      <img
                        src={thumb.dataUrl}
                        alt={`${env.name} 实时预览`}
                        className="h-full w-full object-cover object-top"
                      />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-3 text-center">
                        <EnvIdentityAvatar
                          envId={env.id}
                          name={env.name}
                          status={env.status}
                          hasError={Boolean(env.error)}
                          size="md"
                        />
                        <span className="max-w-full truncate text-xs text-muted-foreground">
                          {running
                            ? thumb?.error
                              ? '暂未捕获到画面'
                              : '等待实时画面…'
                            : env.status === 'dormant'
                              ? '已休眠 · 登录态已保留'
                              : (statusLabel[env.status] ?? env.status)}
                        </span>
                      </div>
                    )}

                    <div className="pointer-events-none absolute top-2 left-2 flex items-center gap-1.5 rounded-full border border-border bg-sheet/85 px-2 py-0.5 text-[length:var(--font-size-micro)] font-medium text-foreground backdrop-blur-sm">
                      <StatusDot tone={envStatusTone(env)} className={cn(agentActive && 'animate-pulse')} />
                      <span>{statusLabel[env.status] ?? env.status}</span>
                    </div>

                    {(agentActive || humanTakenOver) && (
                      <div
                        className={cn(
                          'pointer-events-none absolute top-2 right-2 rounded-full border px-2 py-0.5 text-[length:var(--font-size-micro)] font-medium backdrop-blur-sm',
                          agentActive
                            ? 'border-accent-seed/40 bg-accent-soft/90 text-accent-text'
                            : 'border-success/40 bg-success-soft/90 text-success-text',
                        )}
                      >
                        {agentActive ? env.agentSession?.label || env.leaseLabel || ownerLabel.agent : ownerLabel.human}
                      </div>
                    )}
                  </button>

                  <div className="flex min-w-0 flex-col gap-2 p-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <EnvIdentityAvatar
                        envId={env.id}
                        name={env.name}
                        status={env.status}
                        hasError={Boolean(env.error)}
                        size="sm"
                      />
                      <button
                        type="button"
                        data-slot="fleet-card-name"
                        title={env.name}
                        onClick={() => onOpenEnvironment(env.id)}
                        className="min-w-0 flex-1 cursor-pointer truncate text-left text-[13px] font-medium text-foreground hover:underline"
                      >
                        {env.name}
                      </button>
                      <span
                        data-slot="fleet-card-proxy"
                        title={safeProxy}
                        className="max-w-[44%] min-w-0 shrink truncate font-mono text-[length:var(--font-size-micro)] text-muted-foreground"
                      >
                        {safeProxy}
                      </span>
                    </div>

                    <p
                      data-slot="fleet-card-url"
                      className="min-w-0 truncate font-mono text-[length:var(--font-size-micro)] text-subtle-foreground"
                      title={env.title ? `${env.title} · ${safeUrl}` : safeUrl}
                    >
                      {env.title ? `${env.title} · ${safeUrl}` : safeUrl}
                    </p>

                    <div className="flex items-center justify-between gap-1.5 pt-0.5">
                      <div className="flex items-center gap-1">
                        {running ? (
                          <>
                            {agentActive && (
                              <Button
                                size="xs"
                                variant="secondary"
                                data-slot="fleet-takeover-button"
                                onClick={() => onTakeover(env.id)}
                              >
                                <Icon name="Grab" className="size-3" />
                                接管
                              </Button>
                            )}
                            {humanTakenOver && (
                              <Button
                                size="xs"
                                variant="outline"
                                data-slot="fleet-release-button"
                                onClick={() => onRelease(env.id)}
                              >
                                <Icon name="Release" className="size-3" />
                                交还给 Agent
                              </Button>
                            )}
                            <Button
                              size="xs"
                              variant="ghost"
                              data-slot="fleet-hibernate-button"
                              disabled={agentActive}
                              onClick={() => onHibernate(env.id)}
                            >
                              休眠
                            </Button>
                          </>
                        ) : (
                          <Button
                            size="xs"
                            variant="outline"
                            data-slot="fleet-start-button"
                            onClick={() => onStart(env.id)}
                          >
                            <Icon name="Play" className="size-3" />
                            {env.status === 'dormant' ? '唤醒' : '启动'}
                          </Button>
                        )}
                      </div>
                      <Button size="xs" variant="ghost" onClick={() => onOpenEnvironment(env.id)}>
                        进入
                      </Button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
