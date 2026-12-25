import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '@/components/icons';
import { EnvIdentityAvatar } from '@/components/identity-glyphs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { StatusDot, type StatusDotTone } from '@/components/ui/status-dot';
import { formatLocalTime } from '@/lib/format';
import { HONEST_HIBERNATE_SUMMARY, ownerLabel, statusLabel } from '@/lib/labels';
import { cn, isImeEvent } from '@/lib/utils';
import type { PendingDirtyHibernate } from '@/state/environment-store';
import { pluginActions, usePluginState } from '@/state/plugin-store';
import { redactProxyUrl, redactUrl } from '@shared/redact';
import type {
  Environment,
  EnvironmentThumbnailItem,
  PageKey,
  PreviewRequest,
  SpaceId,
  TabState,
  TargetAbsentReason,
} from '@shared/types';
import { DirtyHibernateDialog } from './dirty-hibernate-dialog';

type FleetFilter = 'all' | 'running' | 'agent' | 'inactive';

const REFRESH_INTERVAL_MS = 8_000;

interface Props {
  environments: Environment[];
  selected?: string;
  pinnedEnvIds?: readonly string[];
  onTogglePin?: (id: string, pinned: boolean, name?: string) => void | Promise<boolean | void>;
  onOpenEnvironment: (id: string) => void;
  onStart: (id: string) => void;
  onHibernate: (id: string, options?: { discardUnsaved?: boolean; confirmToken?: string }) => void;
  /** 由上层统一调用主进程预检获取 `confirmToken` 并托管脏页确认弹窗（避免双弹窗与令牌丢失）。 */
  delegateDirtyConfirm?: boolean;
  onTakeover: (id: string, options?: { expectedKey?: Partial<PageKey> }) => void;
  onRelease: (id: string) => void;
  onClose: () => void;
}

interface CardTargetInfo {
  space: SpaceId;
  tab?: TabState;
  keySig: string;
  absentReason?: TargetAbsentReason;
  title: string;
  url: string;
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

function spaceDisplayName(space: SpaceId): string {
  return space === 'agent' ? 'Agent 空间' : '我的空间';
}

function thumbCacheKey(envId: string, space: SpaceId): string {
  return `${envId}:${space}`;
}

function itemPageKeySig(item: EnvironmentThumbnailItem): string {
  if (item.actualKey) {
    return `${item.actualKey.envId}|${item.actualKey.spaceId}|${item.actualKey.tabId}|${item.actualKey.documentVersion}`;
  }
  if (item.tabId) {
    return `${item.envId}|${item.space}|${item.tabId}|${item.documentVersion ?? 1}`;
  }
  return '';
}

function absentLabel(reason?: TargetAbsentReason): string {
  if (reason === 'tab-sleeping') return 'Agent 页面休眠中';
  return 'Agent 空间暂无活动页面';
}

/**
 * 解析巡检卡片的唯一权威目标（图、文、徽章、进入/接管同源）：
 * - 在「AI 活跃」筛选下强锁定 `agent` Space，绝不回退读取 `person` 或顶层 `env.title/currentUrl`；
 * - 其他视图下绑定 `env.activeSpaceId`，仅在无 `spaces` 结构（停机/休眠/旧夹具）时读顶层标题与 URL。
 */
function resolveCardTarget(env: Environment, filter: FleetFilter): CardTargetInfo {
  const targetSpace: SpaceId = filter === 'agent' ? 'agent' : (env.activeSpaceId ?? 'person');
  const hasSpaces = Array.isArray(env.spaces) && env.spaces.length > 0;
  const spaceObj = env.spaces?.find((item) => item.id === targetSpace);

  if (targetSpace === 'agent') {
    if (env.status !== 'running') {
      return { space: 'agent', keySig: '', absentReason: 'env-stopped', title: '', url: '' };
    }
    if (!spaceObj || spaceObj.tabs.length === 0) {
      return { space: 'agent', keySig: '', absentReason: 'space-has-no-tab', title: '', url: '' };
    }
    const tab = spaceObj.activeTabId
      ? spaceObj.tabs.find((item) => item.id === spaceObj.activeTabId)
      : spaceObj.tabs[0];
    if (!tab) {
      return { space: 'agent', keySig: '', absentReason: 'target-destroyed', title: '', url: '' };
    }
    if (tab.sleeping) {
      return { space: 'agent', tab, keySig: '', absentReason: 'tab-sleeping', title: tab.title, url: '' };
    }
    return {
      space: 'agent',
      tab,
      keySig: `${env.id}|agent|${tab.id}|${tab.documentVersion ?? 1}`,
      title: tab.title,
      url: tab.url,
    };
  }

  if (hasSpaces) {
    const tab = spaceObj?.activeTabId
      ? spaceObj.tabs.find((item) => item.id === spaceObj.activeTabId)
      : spaceObj?.tabs[0];
    if (!tab) {
      return { space: 'person', keySig: '', absentReason: 'space-has-no-tab', title: '', url: '' };
    }
    if (tab.sleeping) {
      return { space: 'person', tab, keySig: '', absentReason: 'tab-sleeping', title: tab.title, url: '' };
    }
    return {
      space: 'person',
      tab,
      keySig: `${env.id}|person|${tab.id}|${tab.documentVersion ?? 1}`,
      title: tab.title,
      url: tab.url,
    };
  }

  return {
    space: targetSpace,
    keySig: '',
    title: env.title ?? '',
    url: env.currentUrl || env.startUrl || '',
  };
}

function formatSafeCardDisplay(target: CardTargetInfo, isRunning: boolean): { text: string; title: string } {
  if (target.space === 'agent' && target.absentReason) {
    const msg = absentLabel(target.absentReason);
    return { text: msg, title: msg };
  }
  const safeUrl = target.url ? redactUrl(target.url) : isRunning ? '未打开页面' : '未打开页面';
  const text = target.title ? `${target.title} · ${safeUrl}` : safeUrl;
  return { text, title: text };
}

function shouldClearOnFailure(item: EnvironmentThumbnailItem): boolean {
  return Boolean(item.targetAbsentReason) || item.error === 'TARGET_CHANGED';
}

function countDirtyTabs(env: Environment): number {
  const tabs = env.spaces.length > 0 ? env.spaces.flatMap((space) => space.tabs) : (env.tabs ?? []);
  const dirtyCount = tabs.filter((tab) => tab.editDirtiness === 'edited' || tab.editDirtiness === 'unknown').length;
  return dirtyCount > 0 ? dirtyCount : 1;
}

/**
 * 实时巡检墙（⌘E）：
 * - 仅复用主进程 `captureThumbnails`（`wc.capturePage(undefined, { stayHidden: true })`）按需抓拍；
 * - 「AI 活跃」视图强绑定 `purpose: 'agent-task'` 与 `expectedSpace: 'agent'`，图/文/进入/接管四同源，绝不拿 Person 页顶替；
 * - 追踪每张卡片的缩略图新鲜度：目标 `PageKey` 变化立即清旧图，同键连续失败提示过期与重试；
 * - 卸载时立即清理定时器并置取消标志，所有 URL 与代理展示均复用 `redactUrl` 脱敏凭据。
 */
export function EnvironmentFleetWall({
  environments,
  selected,
  pinnedEnvIds,
  onTogglePin,
  onOpenEnvironment,
  onStart,
  onHibernate,
  delegateDirtyConfirm = false,
  onTakeover,
  onRelease,
  onClose,
}: Props) {
  const { settings } = usePluginState();
  const [filter, setFilter] = useState<FleetFilter>('all');
  const [query, setQuery] = useState('');
  const [thumbnails, setThumbnails] = useState<Record<string, EnvironmentThumbnailItem>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [dirtyTarget, setDirtyTarget] = useState<PendingDirtyHibernate | null>(null);
  const [dirtyBusy, setDirtyBusy] = useState(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const requestSeqRef = useRef(0);

  const effectivePinnedSet = useMemo(
    () => new Set(pinnedEnvIds ?? settings.pinnedEnvIds ?? []),
    [pinnedEnvIds, settings.pinnedEnvIds],
  );

  const handleTogglePin = useCallback(
    (env: Environment, currentlyPinned: boolean) => {
      if (onTogglePin) {
        void onTogglePin(env.id, !currentlyPinned, env.name);
        return;
      }
      void pluginActions.setEnvPinned(env.id, !currentlyPinned, env.name);
    },
    [onTogglePin],
  );

  const handleHibernateClick = useCallback(
    (env: Environment) => {
      if (!delegateDirtyConfirm && (env.editDirtiness === 'edited' || env.editDirtiness === 'unknown')) {
        setDirtyTarget({
          envId: env.id,
          envName: env.name,
          dirtyTabCount: countDirtyTabs(env),
          dirtiness: env.editDirtiness,
        });
        return;
      }
      onHibernate(env.id);
    },
    [delegateDirtyConfirm, onHibernate],
  );

  const runningEnvs = useMemo(() => environments.filter((env) => env.status === 'running'), [environments]);
  const agentActiveCount = useMemo(() => environments.filter(isAgentOperating).length, [environments]);
  const inactiveCount = useMemo(() => environments.filter(isInactive).length, [environments]);

  const capturePlan = useMemo(() => {
    if (filter === 'agent') {
      const requests: PreviewRequest[] = [];
      const activeKeys = new Map<string, string>();
      for (const env of runningEnvs) {
        if (!isAgentOperating(env)) continue;
        const target = resolveCardTarget(env, 'agent');
        if (target.absentReason || !target.tab) continue;
        activeKeys.set(thumbCacheKey(env.id, 'agent'), target.keySig);
        requests.push({
          envId: env.id,
          purpose: 'agent-task',
          expectedSpace: 'agent',
          expectedKey: {
            envId: env.id,
            spaceId: 'agent',
            tabId: target.tab.id,
            documentVersion: target.tab.documentVersion ?? 1,
          },
        });
      }
      const planKey = `agent:${requests
        .map((req) => `${req.envId}:${req.expectedKey?.tabId ?? ''}:${req.expectedKey?.documentVersion ?? 1}`)
        .sort()
        .join(',')}`;
      return {
        planKey,
        payload: requests as ReadonlyArray<string | PreviewRequest>,
        count: requests.length,
        activeKeys,
      };
    }

    const ids = runningEnvs.map((env) => env.id).sort();
    const activeKeys = new Map<string, string>();
    for (const env of runningEnvs) {
      const target = resolveCardTarget(env, filter);
      if (!target.absentReason) {
        activeKeys.set(thumbCacheKey(env.id, target.space), target.keySig);
      }
    }
    return {
      planKey: `workspace:${ids.join(',')}`,
      payload: ids as ReadonlyArray<string | PreviewRequest>,
      count: ids.length,
      activeKeys,
    };
  }, [filter, runningEnvs]);

  const latestActiveKeysRef = useRef<Map<string, string>>(capturePlan.activeKeys);
  const pendingRefreshRef = useRef<{ payload: ReadonlyArray<string | PreviewRequest>; manual: boolean } | null>(null);
  const captureOnceRef = useRef<
    (payload: ReadonlyArray<string | PreviewRequest>, options?: { manual?: boolean }) => Promise<void>
  >(async () => {});

  // 运行中集合收缩或目标 PageKey 变化时立即裁剪过期缩略图缓存，避免错图与内存滞留
  const activeSnapshotKey = useMemo(() => {
    const runningEntries = runningEnvs.map((env) => {
      const target = resolveCardTarget(env, filter);
      return `${thumbCacheKey(env.id, target.space)}=${target.absentReason ? 'absent' : target.keySig}`;
    });
    return `${filter}|${runningEntries.sort().join(';')}`;
  }, [runningEnvs, filter]);

  const [prevSnapshotKey, setPrevSnapshotKey] = useState(activeSnapshotKey);
  if (prevSnapshotKey !== activeSnapshotKey) {
    setPrevSnapshotKey(activeSnapshotKey);
    const liveKeys = new Map<string, string>();
    for (const env of runningEnvs) {
      for (const space of ['person', 'agent'] as const) {
        const target = resolveCardTarget(env, space === 'agent' ? 'agent' : 'all');
        if (target.space === space && !target.absentReason) {
          liveKeys.set(thumbCacheKey(env.id, space), target.keySig);
        }
      }
    }
    setThumbnails((prev) => {
      let changed = false;
      const next: Record<string, EnvironmentThumbnailItem> = {};
      for (const [key, item] of Object.entries(prev)) {
        const expectedSig = liveKeys.get(key);
        if (expectedSig === undefined) {
          changed = true;
          continue;
        }
        const itemSig = itemPageKeySig(item);
        if (itemSig && expectedSig && itemSig !== expectedSig) {
          changed = true;
          continue;
        }
        next[key] = item;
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
    latestActiveKeysRef.current = capturePlan.activeKeys;
    if (capturePlan.count === 0) {
      pendingRefreshRef.current = null;
    }
  }, [capturePlan]);

  const takePendingRefresh = useCallback((): {
    payload: ReadonlyArray<string | PreviewRequest>;
    manual: boolean;
  } | null => {
    const next = pendingRefreshRef.current;
    pendingRefreshRef.current = null;
    return next;
  }, []);

  const captureOnce = useCallback(
    async (payload: ReadonlyArray<string | PreviewRequest>, options?: { manual?: boolean }) => {
      if (payload.length === 0 || !mountedRef.current) return;
      if (inFlightRef.current) {
        pendingRefreshRef.current = {
          payload,
          manual: Boolean(options?.manual) || Boolean(pendingRefreshRef.current?.manual),
        };
        return;
      }
      pendingRefreshRef.current = null;
      inFlightRef.current = true;
      const seq = ++requestSeqRef.current;
      if (options?.manual && mountedRef.current) setRefreshing(true);
      try {
        const items = await window.envApi.captureThumbnails(payload);
        if (!mountedRef.current || seq !== requestSeqRef.current || !Array.isArray(items)) return;
        const allowedKeys = latestActiveKeysRef.current;
        setThumbnails((prev) => {
          const next: Record<string, EnvironmentThumbnailItem> = {};
          for (const [key, entry] of Object.entries(prev)) {
            const envId = key.slice(0, key.indexOf(':'));
            const envStillAllowed = [...allowedKeys.keys()].some((k) => k.startsWith(`${envId}:`));
            if (allowedKeys.has(key) || (!key.endsWith(':agent') && envStillAllowed)) {
              next[key] = entry;
            }
          }
          for (const item of items) {
            const key = thumbCacheKey(item.envId, item.space);
            if (!allowedKeys.has(key)) continue;
            const expectedSig = allowedKeys.get(key) ?? '';
            const itemSig = itemPageKeySig(item);
            if (itemSig && expectedSig && itemSig !== expectedSig) {
              // 抓图返回时目标已换代：立即丢弃旧图，绝不串页显示
              delete next[key];
              continue;
            }
            const existing = next[key];
            const existingSig = existing ? itemPageKeySig(existing) : '';
            const samePage = !itemSig || !existingSig || itemSig === existingSig;
            if (item.dataUrl) {
              next[key] = {
                ...item,
                consecutiveFailures: 0,
                stale: false,
                error: undefined,
                targetAbsentReason: undefined,
              };
            } else if (shouldClearOnFailure(item)) {
              next[key] = {
                ...item,
                dataUrl: undefined,
                consecutiveFailures: (existing && samePage ? (existing.consecutiveFailures ?? 0) : 0) + 1,
                stale: true,
              };
            } else if (item.error && existing?.dataUrl && samePage) {
              // 同 PageKey 瞬态失败保留上次成功图，但立即打上过期提示并累计连续失败次数
              next[key] = {
                ...existing,
                error: item.error,
                stale: true,
                consecutiveFailures: (existing.consecutiveFailures ?? 0) + 1,
              };
            } else {
              next[key] = {
                ...item,
                consecutiveFailures: (existing && samePage ? (existing.consecutiveFailures ?? 0) : 0) + 1,
                stale: Boolean(item.error),
              };
            }
          }
          return next;
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn('[fleet-wall] captureThumbnails failed:', message);
        if (mountedRef.current && seq === requestSeqRef.current) {
          const allowedKeys = latestActiveKeysRef.current;
          const requestedKeys = payload.map((entry) => {
            if (typeof entry === 'string') {
              const personKey = thumbCacheKey(entry, 'person');
              return allowedKeys.has(personKey) ? personKey : thumbCacheKey(entry, 'agent');
            }
            const space = entry.purpose === 'agent-task' ? 'agent' : (entry.expectedSpace ?? 'person');
            return thumbCacheKey(entry.envId, space);
          });
          setThumbnails((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const key of requestedKeys) {
              const existing = next[key];
              if (!existing || !allowedKeys.has(key)) continue;
              changed = true;
              next[key] = {
                ...existing,
                error: message,
                stale: true,
                consecutiveFailures: (existing.consecutiveFailures ?? 0) + 1,
              };
            }
            return changed ? next : prev;
          });
        }
      } finally {
        inFlightRef.current = false;
        const pending = takePendingRefresh();
        const allowedKeys = latestActiveKeysRef.current;
        const validPending = pending
          ? pending.payload.filter((entry) => {
              if (typeof entry === 'string')
                return (
                  allowedKeys.has(thumbCacheKey(entry, 'person')) ||
                  [...allowedKeys.keys()].some((k) => k.startsWith(`${entry}:`))
                );
              const space = entry.purpose === 'agent-task' ? 'agent' : (entry.expectedSpace ?? 'person');
              return allowedKeys.has(thumbCacheKey(entry.envId, space));
            })
          : [];
        if (mountedRef.current && pending && validPending.length > 0) {
          if (options?.manual && !pending.manual) setRefreshing(false);
          void captureOnceRef.current(validPending, { manual: pending.manual });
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
      if (cancelled || document.hidden || capturePlan.count === 0) return;
      void captureOnce(capturePlan.payload);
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
  }, [capturePlan, captureOnce]);

  const handleManualRefresh = useCallback(async () => {
    await captureOnce(capturePlan.payload, { manual: true });
  }, [capturePlan, captureOnce]);

  const handleRetryCard = useCallback(
    (env: Environment, target: CardTargetInfo) => {
      if (target.space === 'agent') {
        if (!target.tab || target.absentReason) return;
        void captureOnce(
          [
            {
              envId: env.id,
              purpose: 'agent-task',
              expectedSpace: 'agent',
              expectedKey: {
                envId: env.id,
                spaceId: 'agent',
                tabId: target.tab.id,
                documentVersion: target.tab.documentVersion ?? 1,
              },
            },
          ],
          { manual: true },
        );
        return;
      }
      void captureOnce([env.id], { manual: true });
    },
    [captureOnce],
  );

  const handleOpenCardTarget = useCallback(
    async (env: Environment, target: CardTargetInfo) => {
      if (env.status === 'running' && target.space === 'agent' && env.activeSpaceId !== 'agent') {
        try {
          await window.envApi.spaceSelect(env.id, 'agent');
        } catch (err) {
          console.warn('[fleet-wall] spaceSelect(agent) failed:', err instanceof Error ? err.message : String(err));
        }
      }
      onOpenEnvironment(env.id);
    },
    [onOpenEnvironment],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return environments.filter((env) => {
      if (filter === 'running' && env.status !== 'running') return false;
      if (filter === 'agent' && !isAgentOperating(env)) return false;
      if (filter === 'inactive' && !isInactive(env)) return false;
      if (!q) return true;
      const target = resolveCardTarget(env, filter);
      const safeProxy = redactProxyUrl(env.proxy);
      const safeUrl = target.url ? redactUrl(target.url) : '';
      return [env.id, env.name, safeProxy, target.title, safeUrl]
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
            disabled={refreshing || capturePlan.count === 0}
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
              const cardTarget = resolveCardTarget(env, filter);
              const rawThumb = thumbnails[thumbCacheKey(env.id, cardTarget.space)];
              const thumbMatchesKey = (() => {
                if (!rawThumb) return false;
                if (cardTarget.absentReason) return false;
                const sig = itemPageKeySig(rawThumb);
                return !sig || !cardTarget.keySig || sig === cardTarget.keySig;
              })();
              const thumb = thumbMatchesKey ? rawThumb : undefined;
              const isSelected = env.id === selected;
              const isPinned = env.isPinned ?? effectivePinnedSet.has(env.id);
              const safeDisplay = formatSafeCardDisplay(cardTarget, running);
              const safeProxy = redactProxyUrl(env.proxy) || '直连';
              const staleCount = thumb?.consecutiveFailures ?? 0;
              const showStaleBanner = Boolean(running && thumb?.stale && thumb?.dataUrl);
              const showAgentTakeover = Boolean(
                running && agentActive && cardTarget.space === 'agent' && !cardTarget.absentReason && cardTarget.tab,
              );
              const takeoverExpectedKey: Partial<PageKey> | undefined =
                thumb?.actualKey ??
                (cardTarget.tab
                  ? {
                      envId: env.id,
                      spaceId: 'agent',
                      tabId: cardTarget.tab.id,
                      documentVersion: cardTarget.tab.documentVersion ?? 1,
                    }
                  : undefined);
              const showViewAgentShortcut = Boolean(running && agentActive && cardTarget.space === 'person');
              const capturedClock = thumb?.capturedAt ? formatLocalTime(thumb.capturedAt) : '';

              return (
                <article
                  key={env.id}
                  data-slot="fleet-card"
                  data-env-id={env.id}
                  data-target-space={cardTarget.space}
                  data-target-tab-id={cardTarget.tab?.id ?? ''}
                  data-selected={isSelected ? 'true' : undefined}
                  className={cn(
                    'flex min-w-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border bg-sheet',
                    isSelected ? 'border-surface-selected-border ring-1 ring-surface-selected-border' : 'border-border',
                  )}
                >
                  <button
                    type="button"
                    data-slot="fleet-card-preview"
                    aria-label={`进入环境 ${env.name}（${spaceDisplayName(cardTarget.space)}）`}
                    onClick={() => void handleOpenCardTarget(env, cardTarget)}
                    className="group relative aspect-[16/10] w-full cursor-pointer overflow-hidden border-b border-border bg-surface-recessed text-left outline-none focus-visible:[box-shadow:inset_0_0_0_1px_var(--border-focus)]"
                  >
                    {running && thumb?.dataUrl ? (
                      <img
                        src={thumb.dataUrl}
                        alt={`${env.name} ${spaceDisplayName(cardTarget.space)}预览`}
                        className="h-full w-full object-cover object-top"
                      />
                    ) : (
                      <div
                        data-slot={
                          cardTarget.space === 'agent' && cardTarget.absentReason ? 'fleet-agent-empty' : undefined
                        }
                        className="flex h-full w-full flex-col items-center justify-center gap-2 px-3 text-center"
                      >
                        <EnvIdentityAvatar
                          envId={env.id}
                          name={env.name}
                          status={env.status}
                          hasError={Boolean(env.error)}
                          size="md"
                        />
                        <span className="max-w-full text-xs leading-snug text-muted-foreground">
                          {running
                            ? cardTarget.space === 'agent' && cardTarget.absentReason
                              ? absentLabel(cardTarget.absentReason)
                              : thumb?.error
                                ? '暂未捕获到画面'
                                : '等待实时画面…'
                            : env.status === 'dormant'
                              ? '已休眠 · 保留登录状态与标签网址，唤醒时页面会重新加载'
                              : (statusLabel[env.status] ?? env.status)}
                        </span>
                      </div>
                    )}

                    <div className="pointer-events-none absolute top-2 left-2 flex items-center gap-1.5 rounded-full border border-border bg-sheet/85 px-2 py-0.5 text-[length:var(--font-size-micro)] font-medium text-foreground backdrop-blur-sm">
                      <StatusDot tone={envStatusTone(env)} className={cn(agentActive && 'animate-pulse')} />
                      <span>{statusLabel[env.status] ?? env.status}</span>
                    </div>

                    {running && (
                      <div
                        data-slot="fleet-card-space"
                        className={cn(
                          'pointer-events-none absolute top-2 right-2 rounded-full border px-2 py-0.5 text-[length:var(--font-size-micro)] font-medium backdrop-blur-sm',
                          cardTarget.space === 'agent'
                            ? agentActive
                              ? 'border-accent-seed/40 bg-accent-soft/90 text-accent-text'
                              : 'border-border bg-sheet/85 text-foreground'
                            : humanTakenOver
                              ? 'border-success/40 bg-success-soft/90 text-success-text'
                              : 'border-border bg-sheet/85 text-foreground',
                        )}
                      >
                        {spaceDisplayName(cardTarget.space)}
                        {cardTarget.space === 'agent' && agentActive
                          ? ` · ${env.agentSession?.label || env.leaseLabel || ownerLabel.agent}`
                          : ''}
                      </div>
                    )}

                    {showStaleBanner && (
                      <div
                        data-slot="fleet-card-stale"
                        data-consecutive-failures={staleCount}
                        className="pointer-events-none absolute right-2 bottom-2 left-2 truncate rounded-[var(--radius-sm)] border border-warning/40 bg-warning-soft/95 px-2 py-0.5 text-[length:var(--font-size-micro)] text-warning-text backdrop-blur-sm"
                      >
                        {staleCount >= 2
                          ? `画面未更新 · 上次采集于 ${capturedClock || '--:--:--'}`
                          : `画面可能过期 · ${capturedClock || '--:--:--'}`}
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
                        onClick={() => void handleOpenCardTarget(env, cardTarget)}
                        className="min-w-0 flex-1 cursor-pointer truncate text-left text-[13px] font-medium text-foreground hover:underline"
                      >
                        {env.name}
                      </button>
                      {isPinned && (
                        <Badge
                          variant="secondary"
                          data-slot="fleet-card-pinned"
                          className="shrink-0 gap-1 text-[length:var(--font-size-micro)]"
                        >
                          <Icon name="Lock" className="size-3" />
                          已固定
                        </Badge>
                      )}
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
                      title={safeDisplay.title}
                    >
                      {safeDisplay.text}
                    </p>

                    <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                      <div className="flex flex-wrap items-center gap-1">
                        {running ? (
                          <>
                            {showAgentTakeover && (
                              <Button
                                size="xs"
                                variant="secondary"
                                data-slot="fleet-takeover-button"
                                onClick={() =>
                                  onTakeover(
                                    env.id,
                                    takeoverExpectedKey ? { expectedKey: takeoverExpectedKey } : undefined,
                                  )
                                }
                              >
                                <Icon name="Grab" className="size-3" />
                                接管
                              </Button>
                            )}
                            {showViewAgentShortcut && (
                              <Button
                                size="xs"
                                variant="outline"
                                data-slot="fleet-view-agent-button"
                                onClick={() => setFilter('agent')}
                              >
                                查看 Agent 页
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
                            {staleCount >= 2 && (
                              <Button
                                size="xs"
                                variant="outline"
                                data-slot="fleet-card-retry"
                                onClick={() => handleRetryCard(env, cardTarget)}
                              >
                                重试
                              </Button>
                            )}
                            <Button
                              size="xs"
                              variant="ghost"
                              data-slot="fleet-hibernate-button"
                              disabled={agentActive}
                              title={`休眠：${HONEST_HIBERNATE_SUMMARY}`}
                              onClick={() => handleHibernateClick(env)}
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
                        <Button
                          size="xs"
                          variant={isPinned ? 'secondary' : 'ghost'}
                          data-slot="fleet-pin-button"
                          aria-pressed={isPinned}
                          title={isPinned ? '取消固定（允许自动休眠与 LRU 回收）' : '固定环境（免自动休眠与 LRU 回收）'}
                          onClick={() => handleTogglePin(env, isPinned)}
                        >
                          <Icon name="Lock" className="size-3" />
                          {isPinned ? '已固定' : '固定'}
                        </Button>
                      </div>
                      <Button size="xs" variant="ghost" onClick={() => void handleOpenCardTarget(env, cardTarget)}>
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

      <DirtyHibernateDialog
        target={dirtyTarget}
        busy={dirtyBusy}
        onCancel={() => setDirtyTarget(null)}
        onPin={async (target) => {
          setDirtyBusy(true);
          try {
            const ok = onTogglePin
              ? await onTogglePin(target.envId, true, target.envName)
              : await pluginActions.setEnvPinned(target.envId, true, target.envName);
            if (ok !== false) setDirtyTarget(null);
          } finally {
            setDirtyBusy(false);
          }
        }}
        onDiscardAndHibernate={(target) => {
          setDirtyTarget(null);
          onHibernate(
            target.envId,
            target.confirmToken
              ? { discardUnsaved: true, confirmToken: target.confirmToken }
              : { discardUnsaved: true },
          );
        }}
      />
    </section>
  );
}
