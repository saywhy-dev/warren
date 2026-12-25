import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { isImeEvent } from '@/lib/utils';
import { hostEnvApi } from '@/lib/host-bridge';
import { environmentActions, type PendingDirtyHibernate } from '@/state/environment-store';
import { pluginActions } from '@/state/plugin-store';
import { redactProxyUrl, redactUrl } from '@shared/redact';
import type { Environment, PageKey } from '@shared/types';
import { DirtyHibernateDialog } from './dirty-hibernate-dialog';
import { type FleetCardCallbacks } from './fleet-wall-card';
import { FleetVirtualSection, FleetWallToolbar } from './fleet-wall-section';
import {
  applyFrozenOrder,
  countDirtyTabs,
  FLEET_PADDING_BOTTOM,
  FLEET_PADDING_TOP,
  INACTIVE_AUTO_COLLAPSE_THRESHOLD,
  isAgentOperating,
  isFleetFilter,
  isInactive,
  needsAttention,
  partitionByPriority,
  resolveCardTarget,
  type CardTargetInfo,
  type EnvironmentFleetWallHandle,
  type FleetFilter,
  type FleetWallViewState,
  type FrozenOrder,
  type PriorityBuckets,
} from './fleet-wall-model';
import { useFleetThumbnailQueue, useFleetVirtualLayout } from './fleet-wall-virtual';

export { middleEllipsis } from './fleet-wall-model';
export type { EnvironmentFleetWallHandle, FleetFilter, FleetWallViewState } from './fleet-wall-model';

interface Props {
  environments: Environment[];
  selected?: string;
  onTogglePin?: (id: string, pinned: boolean, name?: string) => void | Promise<boolean | void>;
  onOpenEnvironment: (id: string) => void;
  onStart: (id: string) => void;
  onHibernate: (id: string, options?: { discardUnsaved?: boolean; confirmToken?: string }) => void;
  /** 由上层统一调用主进程预检获取 `confirmToken` 并托管脏页确认弹窗（避免双弹窗与令牌丢失）。 */
  delegateDirtyConfirm?: boolean;
  onTakeover: (id: string, options?: { expectedKey?: Partial<PageKey> }) => void;
  /** `attention` 卡片「查看并接管」动作：若提供，则在接管成功后切回舞台目标环境。 */
  onViewAndTakeover?: (id: string, options?: { expectedKey?: Partial<PageKey> }) => void;
  onRelease: (id: string) => void;
  onApproveControl?: (id: string) => void;
  onRejectControl?: (id: string) => void;
  /** 仅结束 Agent 托管会话（不强跳 Person 页面）；省略时走 `environmentActions.finishAgentSession`。 */
  onEndSession?: (id: string) => void;
  initialViewState?: Partial<FleetWallViewState>;
  onViewStateChange?: (next: FleetWallViewState) => void;
  controlRef?: RefObject<EnvironmentFleetWallHandle | null>;
  onClose: () => void;
}

/**
 * 实时巡检墙（⌘E）：
 * - 按四级任务紧急度分层：需人工处理 → Agent 任务与控制态 → 运行中空闲 → 已休眠与已停止紧凑列表行；
 * - 使用产品库 `RadioGroup` 承载互斥筛选与唯一汇总统计，支持方向键循环漫游、温和 `aria-live` 播报与焦点守护；
 * - 「Agent 任务」视图强绑定 `purpose: 'agent-task'` 与 `expectedSpace: 'agent'`，图/文/进入/接管四同源，绝不拿 Person 页顶替。
 */
export function EnvironmentFleetWall({
  environments,
  selected,
  onTogglePin,
  onOpenEnvironment,
  onStart,
  onHibernate,
  delegateDirtyConfirm = false,
  onTakeover,
  onViewAndTakeover,
  onRelease,
  onApproveControl,
  onRejectControl,
  onEndSession,
  initialViewState,
  onViewStateChange,
  controlRef,
  onClose,
}: Props) {
  const filterIdPrefix = useId();
  const [filter, setFilterState] = useState<FleetFilter>(() =>
    isFleetFilter(initialViewState?.filter) ? initialViewState.filter : 'all',
  );
  const [query, setQueryState] = useState<string>(() => initialViewState?.query ?? '');
  const [inactiveExpandedPref, setInactiveExpandedPref] = useState<boolean | null>(() =>
    initialViewState?.inactiveExpanded === undefined ? null : initialViewState.inactiveExpanded,
  );
  const [scrollTop, setScrollTop] = useState<number>(() => initialViewState?.scrollTop ?? 0);
  const [anchorEnvIdState, setAnchorEnvIdState] = useState<string | null>(initialViewState?.focusedEnvId ?? null);
  const [pendingFocusVersion, setPendingFocusVersion] = useState(0);
  const [frozenOrder, setFrozenOrder] = useState<FrozenOrder | null>(null);
  const [dirtyTarget, setDirtyTarget] = useState<PendingDirtyHibernate | null>(null);
  const [dirtyBusy, setDirtyBusy] = useState(false);

  const rootRef = useRef<HTMLElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const focusedEnvIdRef = useRef<string | null>(initialViewState?.focusedEnvId ?? null);
  const hoveredEnvIdRef = useRef<string | null>(null);
  const focusedCardEnvIdRef = useRef<string | null>(null);
  const pendingFocusEnvIdRef = useRef<string | null>(null);
  const pendingScrollTargetRef = useRef<{ envId: string; focusAfter: boolean } | null>(null);
  const frozenOrderRef = useRef<FrozenOrder | null>(null);
  const currentBucketsRef = useRef<PriorityBuckets>({ attention: [], agent: [], running: [], inactive: [] });
  const prevVisibleIdsRef = useRef<string[]>([]);
  const dirtyTriggerRef = useRef<HTMLElement | null>(null);
  const onViewStateChangeRef = useRef(onViewStateChange);
  useEffect(() => {
    onViewStateChangeRef.current = onViewStateChange;
  }, [onViewStateChange]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const viewStateRef = useRef<FleetWallViewState>({
    filter: isFleetFilter(initialViewState?.filter) ? initialViewState.filter : 'all',
    query: initialViewState?.query ?? '',
    inactiveExpanded: initialViewState?.inactiveExpanded ?? false,
    scrollTop: initialViewState?.scrollTop ?? 0,
    focusedEnvId: initialViewState?.focusedEnvId ?? null,
  });
  const emitViewState = useCallback((patch: Partial<FleetWallViewState>) => {
    const next: FleetWallViewState = { ...viewStateRef.current, ...patch };
    viewStateRef.current = next;
    onViewStateChangeRef.current?.(next);
  }, []);

  const syncAnchorEnvId = useCallback(() => {
    const next = hoveredEnvIdRef.current ?? focusedCardEnvIdRef.current ?? focusedEnvIdRef.current;
    setAnchorEnvIdState((prev) => (prev === next ? prev : next));
  }, []);
  const clearOrderLock = useCallback(() => {
    if (frozenOrderRef.current !== null) {
      frozenOrderRef.current = null;
      setFrozenOrder(null);
    }
  }, []);
  const lockOrderIfNeeded = useCallback(() => {
    if (frozenOrderRef.current !== null) return;
    const snap = currentBucketsRef.current;
    const next: FrozenOrder = {
      attention: snap.attention.map((env) => env.id),
      agent: snap.agent.map((env) => env.id),
      running: snap.running.map((env) => env.id),
      inactive: snap.inactive.map((env) => env.id),
    };
    frozenOrderRef.current = next;
    setFrozenOrder(next);
  }, []);
  const unlockOrderIfIdle = useCallback(() => {
    if (hoveredEnvIdRef.current === null && focusedCardEnvIdRef.current === null) clearOrderLock();
  }, [clearOrderLock]);

  const setFilter = useCallback(
    (next: FleetFilter) => {
      clearOrderLock();
      setFilterState(next);
      setScrollTop(0);
      if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
      emitViewState({ filter: next, scrollTop: 0 });
    },
    [clearOrderLock, emitViewState],
  );
  const setQuery = useCallback(
    (next: string) => {
      clearOrderLock();
      setQueryState(next);
      setScrollTop(0);
      if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
      emitViewState({ query: next, scrollTop: 0 });
    },
    [clearOrderLock, emitViewState],
  );
  const handleToggleInactive = useCallback(
    (currentExpanded: boolean) => {
      const next = !currentExpanded;
      setInactiveExpandedPref(next);
      emitViewState({ inactiveExpanded: next });
    },
    [emitViewState],
  );

  const runningEnvs = useMemo(() => environments.filter((env) => env.status === 'running'), [environments]);
  const attentionCount = useMemo(() => environments.filter(needsAttention).length, [environments]);
  const agentActiveCount = useMemo(() => environments.filter(isAgentOperating).length, [environments]);
  const inactiveCount = useMemo(() => environments.filter(isInactive).length, [environments]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return environments.filter((env) => {
      if (filter === 'attention' && !needsAttention(env)) return false;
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

  const rawBuckets = useMemo(() => partitionByPriority(filtered), [filtered]);
  const buckets = useMemo(
    () => (frozenOrder ? applyFrozenOrder(rawBuckets, frozenOrder) : rawBuckets),
    [rawBuckets, frozenOrder],
  );
  useEffect(() => {
    currentBucketsRef.current = buckets;
  }, [buckets]);

  const activeTierCount = buckets.attention.length + buckets.agent.length + buckets.running.length;
  const hasSearchInInactive = Boolean(query.trim()) && buckets.inactive.length > 0;
  const defaultInactiveExpanded = !(activeTierCount > 0 && buckets.inactive.length > INACTIVE_AUTO_COLLAPSE_THRESHOLD);
  const showInactiveRows =
    filter === 'inactive' || hasSearchInInactive || (inactiveExpandedPref ?? defaultInactiveExpanded);

  const visibleEnvIds = useMemo(
    () => [
      ...buckets.attention.map((e) => e.id),
      ...buckets.agent.map((e) => e.id),
      ...buckets.running.map((e) => e.id),
      ...(showInactiveRows ? buckets.inactive.map((e) => e.id) : []),
    ],
    [buckets, showInactiveRows],
  );

  const { virtualLayout, mountedCardKeysSig, ioHiddenIds } = useFleetVirtualLayout({
    scrollContainerRef,
    buckets,
    showInactiveRows,
    scrollTop,
    anchorEnvId: anchorEnvIdState,
    environmentCount: environments.length,
  });

  const { thumbnails, refreshing, captureCount, handleManualRefresh, handleRetryCard } = useFleetThumbnailQueue({
    filter,
    runningEnvs,
    nonOverscanVisibleIds: virtualLayout.nonOverscanVisibleIds,
    ioHiddenIds,
    mountedRef,
  });

  const scrollToEnv = useCallback(
    (envId: string, focusAfter = false) => {
      const inInactive = buckets.inactive.some((env) => env.id === envId);
      const loc = virtualLayout.envLocationById.get(envId);
      if (!loc) {
        if (inInactive && !showInactiveRows) {
          pendingScrollTargetRef.current = { envId, focusAfter };
          setInactiveExpandedPref(true);
          emitViewState({ inactiveExpanded: true });
        }
        return;
      }
      pendingScrollTargetRef.current = null;
      let nextTop = virtualLayout.clampedScrollTop;
      if (loc.row.absTop < virtualLayout.clampedScrollTop) {
        nextTop = Math.max(0, loc.row.absTop - FLEET_PADDING_TOP);
      } else if (loc.row.absTop + loc.row.height > virtualLayout.clampedScrollTop + virtualLayout.viewportHeight) {
        nextTop = Math.max(0, loc.row.absTop + loc.row.height - virtualLayout.viewportHeight + FLEET_PADDING_BOTTOM);
      }
      if (scrollContainerRef.current && scrollContainerRef.current.scrollTop !== nextTop) {
        scrollContainerRef.current.scrollTop = nextTop;
      }
      setScrollTop(nextTop);
      emitViewState({ scrollTop: nextTop });
      if (focusAfter) {
        focusedEnvIdRef.current = envId;
        pendingFocusEnvIdRef.current = envId;
        emitViewState({ focusedEnvId: envId });
        syncAnchorEnvId();
        setPendingFocusVersion((v) => v + 1);
      }
    },
    [buckets.inactive, showInactiveRows, virtualLayout, emitViewState, syncAnchorEnvId],
  );

  useImperativeHandle(controlRef, () => ({ scrollToEnv: (id: string) => scrollToEnv(id, true) }), [scrollToEnv]);

  useEffect(() => {
    const pending = pendingScrollTargetRef.current;
    if (!pending) return;
    if (!virtualLayout.envLocationById.has(pending.envId)) {
      if (!buckets.inactive.some((env) => env.id === pending.envId)) pendingScrollTargetRef.current = null;
      return;
    }
    pendingScrollTargetRef.current = null;
    scrollToEnv(pending.envId, pending.focusAfter);
  }, [virtualLayout, buckets.inactive, scrollToEnv]);

  useEffect(() => {
    const targetId = pendingFocusEnvIdRef.current;
    if (!targetId) return;
    const preview = rootRef.current?.querySelector<HTMLElement>(
      `[data-slot="fleet-card"][data-env-id="${CSS.escape(targetId)}"] [data-slot="fleet-card-preview"]`,
    );
    if (preview) {
      pendingFocusEnvIdRef.current = null;
      preview.focus({ preventScroll: true });
    }
  }, [pendingFocusVersion, mountedCardKeysSig]);

  // 挂载时恢复上次滚动偏移与焦点锚点（往返巡检墙 ↔ 舞台不丢定位）
  const restoredOnceRef = useRef(false);
  useEffect(() => {
    if (restoredOnceRef.current) return;
    restoredOnceRef.current = true;
    const initialScrollTop = initialViewState?.scrollTop ?? 0;
    if (initialScrollTop > 0 && scrollContainerRef.current) scrollContainerRef.current.scrollTop = initialScrollTop;
    const initialFocusId = initialViewState?.focusedEnvId;
    if (initialFocusId) {
      const preview = rootRef.current?.querySelector<HTMLElement>(
        `[data-slot="fleet-card"][data-env-id="${CSS.escape(initialFocusId)}"] [data-slot="fleet-card-preview"]`,
      );
      if (preview) {
        focusedEnvIdRef.current = initialFocusId;
        preview.focus({ preventScroll: true });
      }
    }
  }, [initialViewState]);

  // 若正悬停或聚焦的卡片已被移除，及时解除防跳位锁，避免永久冻结
  useEffect(() => {
    if (hoveredEnvIdRef.current && !visibleEnvIds.includes(hoveredEnvIdRef.current)) hoveredEnvIdRef.current = null;
    if (focusedCardEnvIdRef.current && !visibleEnvIds.includes(focusedCardEnvIdRef.current)) {
      focusedCardEnvIdRef.current = null;
    }
    if (hoveredEnvIdRef.current === null && focusedCardEnvIdRef.current === null && frozenOrderRef.current !== null) {
      frozenOrderRef.current = null;
      setFrozenOrder(null);
    }
  }, [visibleEnvIds]);

  const handleCardPointerEnter = useCallback(
    (envId: string) => {
      hoveredEnvIdRef.current = envId;
      syncAnchorEnvId();
      lockOrderIfNeeded();
    },
    [lockOrderIfNeeded, syncAnchorEnvId],
  );
  const handleCardPointerLeave = useCallback(
    (envId: string) => {
      if (hoveredEnvIdRef.current === envId) {
        hoveredEnvIdRef.current = null;
        syncAnchorEnvId();
        unlockOrderIfIdle();
      }
    },
    [unlockOrderIfIdle, syncAnchorEnvId],
  );
  const handleCardFocusCapture = useCallback(
    (envId: string) => {
      focusedEnvIdRef.current = envId;
      focusedCardEnvIdRef.current = envId;
      syncAnchorEnvId();
      emitViewState({ focusedEnvId: envId });
      lockOrderIfNeeded();
    },
    [emitViewState, lockOrderIfNeeded, syncAnchorEnvId],
  );
  const handleCardBlurCapture = useCallback(
    (envId: string, event: FocusEvent<HTMLElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      if (focusedCardEnvIdRef.current === envId) {
        focusedCardEnvIdRef.current = null;
        syncAnchorEnvId();
        unlockOrderIfIdle();
      }
    },
    [unlockOrderIfIdle, syncAnchorEnvId],
  );
  const handleCardKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (isImeEvent(event) || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
      const cardEl = event.currentTarget.closest<HTMLElement>('[data-slot="fleet-card"][data-env-id]');
      if (!cardEl?.dataset.envId) return;
      const currentIdx = visibleEnvIds.indexOf(cardEl.dataset.envId);
      if (currentIdx === -1) return;
      const nextIdx =
        event.key === 'ArrowDown' ? Math.min(visibleEnvIds.length - 1, currentIdx + 1) : Math.max(0, currentIdx - 1);
      const nextId = visibleEnvIds[nextIdx];
      if (nextId && nextId !== cardEl.dataset.envId) {
        event.preventDefault();
        scrollToEnv(nextId, true);
      }
    },
    [visibleEnvIds, scrollToEnv],
  );
  const handleOpenCardTarget = useCallback(
    (env: Environment, target: CardTargetInfo) => {
      void (async () => {
        if (env.status === 'running' && target.space === 'agent' && env.activeSpaceId !== 'agent') {
          try {
            await hostEnvApi.spaceSelect(env.id, 'agent');
          } catch (err) {
            console.warn('[fleet-wall] spaceSelect(agent) failed:', err instanceof Error ? err.message : String(err));
          }
        }
        onOpenEnvironment(env.id);
      })();
    },
    [onOpenEnvironment],
  );
  const handleHibernateClick = useCallback(
    (env: Environment, triggerEl?: HTMLElement | null) => {
      dirtyTriggerRef.current = triggerEl ?? null;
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
  const handleTogglePin = useCallback(
    (env: Environment, currentlyPinned: boolean) => {
      if (onTogglePin) void onTogglePin(env.id, !currentlyPinned, env.name);
      else void pluginActions.setEnvPinned(env.id, !currentlyPinned, env.name);
    },
    [onTogglePin],
  );
  const handleTakeoverCard = useCallback(
    (envId: string, tier: 'attention' | 'agent' | 'running', options?: { expectedKey?: Partial<PageKey> }) => {
      if (tier === 'attention' && onViewAndTakeover) onViewAndTakeover(envId, options);
      else onTakeover(envId, options);
    },
    [onTakeover, onViewAndTakeover],
  );
  const handleApproveControl = useCallback(
    (envId: string) => {
      if (onApproveControl) onApproveControl(envId);
      else void environmentActions.approveAgentControl(envId);
    },
    [onApproveControl],
  );
  const handleRejectControl = useCallback(
    (envId: string) => {
      if (onRejectControl) onRejectControl(envId);
      else void environmentActions.rejectAgentControl(envId);
    },
    [onRejectControl],
  );
  const handleEndSession = useCallback(
    (envId: string) => {
      if (onEndSession) onEndSession(envId);
      else void environmentActions.finishAgentSession(envId);
    },
    [onEndSession],
  );
  const handleFilterAgent = useCallback(() => setFilter('agent'), [setFilter]);

  const cardCallbacks = useMemo<FleetCardCallbacks>(
    () => ({
      onPointerEnter: handleCardPointerEnter,
      onPointerLeave: handleCardPointerLeave,
      onFocusCapture: handleCardFocusCapture,
      onBlurCapture: handleCardBlurCapture,
      onCardKeyDown: handleCardKeyDown,
      onOpenCardTarget: handleOpenCardTarget,
      onStart,
      onHibernateClick: handleHibernateClick,
      onTogglePin: handleTogglePin,
      onTakeover: handleTakeoverCard,
      onRelease,
      onApproveControl: handleApproveControl,
      onRejectControl: handleRejectControl,
      onEndSession: handleEndSession,
      onRetryCard: handleRetryCard,
      onFilterAgent: handleFilterAgent,
    }),
    [
      handleCardPointerEnter,
      handleCardPointerLeave,
      handleCardFocusCapture,
      handleCardBlurCapture,
      handleCardKeyDown,
      handleOpenCardTarget,
      onStart,
      handleHibernateClick,
      handleTogglePin,
      handleTakeoverCard,
      onRelease,
      handleApproveControl,
      handleRejectControl,
      handleEndSession,
      handleRetryCard,
      handleFilterAgent,
    ],
  );

  const filterChips: ReadonlyArray<{ id: FleetFilter; label: string; count: number }> = [
    { id: 'all', label: '全部', count: environments.length },
    { id: 'attention', label: '需人工处理', count: attentionCount },
    { id: 'agent', label: 'Agent 任务', count: agentActiveCount },
    { id: 'running', label: '运行中', count: runningEnvs.length },
    { id: 'inactive', label: '休眠与停机', count: inactiveCount },
  ];

  // 温和读屏播报：仅随筛选类别、搜索词与匹配总数变动，定时缩略图轮询绝不触发复读
  const activeChipLabel = filterChips.find((chip) => chip.id === filter)?.label ?? '全部';
  const trimmedQuery = query.trim();
  const liveAnnouncement = trimmedQuery
    ? `${activeChipLabel}（搜索“${trimmedQuery}”）：共 ${filtered.length} 个环境`
    : `${activeChipLabel}：共 ${filtered.length} 个环境`;

  const focusFilterChip = useCallback(
    (targetFilter: FleetFilter = filter) => {
      rootRef.current?.querySelector<HTMLElement>(`[data-slot="fleet-filter-${targetFilter}"]`)?.focus();
    },
    [filter],
  );

  const restoreFocusAfterDialog = useCallback(() => {
    window.setTimeout(() => {
      if (!mountedRef.current) return;
      const trigger = dirtyTriggerRef.current;
      dirtyTriggerRef.current = null;
      if (trigger && trigger.isConnected && !trigger.hasAttribute('disabled')) {
        trigger.focus();
        return;
      }
      const focusedId = focusedEnvIdRef.current;
      const preview = focusedId
        ? rootRef.current?.querySelector<HTMLElement>(
            `[data-slot="fleet-card"][data-env-id="${CSS.escape(focusedId)}"] [data-slot="fleet-card-preview"]`,
          )
        : null;
      if (preview) preview.focus();
      else focusFilterChip();
    }, 0);
  }, [focusFilterChip]);

  // 焦点守护：当已聚焦的卡片因状态改变/删除离开当前列表导致焦点掉到 document.body 时，迁移到相邻卡片或当前筛选单选项
  useEffect(() => {
    const prevIds = prevVisibleIdsRef.current;
    prevVisibleIdsRef.current = visibleEnvIds;
    if (dirtyTarget) return;
    const focusedId = focusedEnvIdRef.current;
    if (!focusedId || visibleEnvIds.includes(focusedId)) return;
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body && activeEl !== document.documentElement) return;
    const prevIndex = prevIds.indexOf(focusedId);
    const nextId =
      visibleEnvIds.length > 0 ? visibleEnvIds[Math.min(Math.max(prevIndex, 0), visibleEnvIds.length - 1)] : undefined;
    const nextEl = nextId
      ? rootRef.current?.querySelector<HTMLElement>(
          `[data-slot="fleet-card"][data-env-id="${CSS.escape(nextId)}"] [data-slot="fleet-card-preview"]`,
        )
      : null;
    if (nextId && nextEl) {
      focusedEnvIdRef.current = nextId;
      emitViewState({ focusedEnvId: nextId });
      nextEl.focus();
      return;
    }
    focusedEnvIdRef.current = null;
    emitViewState({ focusedEnvId: null });
    focusFilterChip();
  }, [visibleEnvIds, dirtyTarget, focusFilterChip, emitViewState]);

  return (
    <section
      ref={rootRef}
      data-slot="fleet-wall"
      data-order-locked={frozenOrder ? 'true' : undefined}
      aria-label="实时巡检墙"
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-canvas"
    >
      <FleetWallToolbar
        filterIdPrefix={filterIdPrefix}
        filter={filter}
        filterChips={filterChips}
        query={query}
        refreshing={refreshing}
        captureCount={captureCount}
        environmentCount={environments.length}
        onSetFilter={setFilter}
        onSetQuery={setQuery}
        onManualRefresh={() => void handleManualRefresh()}
        onClose={onClose}
      />

      <output aria-live="polite" aria-atomic="true" data-slot="fleet-live-status" className="sr-only">
        {liveAnnouncement}
      </output>

      <div
        ref={scrollContainerRef}
        onScroll={(event) => {
          const nextTop = event.currentTarget.scrollTop;
          setScrollTop(nextTop);
          emitViewState({ scrollTop: nextTop });
        }}
        className="min-h-0 flex-1 overflow-auto p-4"
      >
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
          <div
            data-slot="fleet-grid"
            data-visible-cols={virtualLayout.defaultCols}
            data-total-count={filtered.length}
            className="flex flex-col gap-5"
          >
            {virtualLayout.sections.map((section) => (
              <FleetVirtualSection
                key={section.tier}
                section={section}
                rows={virtualLayout.mountedRowsBySection.get(section.tier) ?? []}
                anchorCard={virtualLayout.anchorCard}
                viewportWidth={virtualLayout.viewportWidth}
                count={buckets[section.tier].length}
                showInactiveRows={showInactiveRows}
                filter={filter}
                selected={selected}
                thumbnails={thumbnails}
                callbacks={cardCallbacks}
                onToggleInactive={handleToggleInactive}
              />
            ))}
          </div>
        )}
      </div>

      <DirtyHibernateDialog
        target={dirtyTarget}
        busy={dirtyBusy}
        onCancel={() => {
          setDirtyTarget(null);
          restoreFocusAfterDialog();
        }}
        onPin={async (target) => {
          setDirtyBusy(true);
          try {
            const ok = onTogglePin
              ? await onTogglePin(target.envId, true, target.envName)
              : await pluginActions.setEnvPinned(target.envId, true, target.envName);
            if (ok !== false) {
              setDirtyTarget(null);
              restoreFocusAfterDialog();
            }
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
          restoreFocusAfterDialog();
        }}
      />
    </section>
  );
}
