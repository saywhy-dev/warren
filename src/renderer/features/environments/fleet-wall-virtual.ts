import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { hostEnvApi } from '@/lib/host-bridge';
import type { Environment, EnvironmentThumbnailItem, PreviewCaptureMode, PreviewRequest } from '@shared/types';
import {
  computeFleetGridCols,
  DEFAULT_FLEET_HEIGHT,
  DEFAULT_FLEET_WIDTH,
  estimateCompactRowHeight,
  estimateFleetRowHeight,
  FLEET_COMPACT_ROW_GAP,
  FLEET_OVERSCAN_ROWS,
  FLEET_PADDING_BOTTOM,
  FLEET_PADDING_TOP,
  FLEET_PREVIEW_ROW_GAP,
  FLEET_SECTION_GAP,
  FLEET_SECTION_HEADER_GAP,
  FLEET_SECTION_HEADER_HEIGHT,
  hasWindowSurfaceStateApi,
  isAgentOperating,
  itemPageKeySig,
  REFRESH_INTERVAL_MS,
  resolveCardTarget,
  shouldClearOnFailure,
  thumbCacheKey,
  type BucketKey,
  type CardTargetInfo,
  type FleetEnvLocation,
  type FleetFilter,
  type FleetSectionLayout,
  type FleetVirtualRow,
  type PriorityBuckets,
} from './fleet-wall-model';

interface UseFleetVirtualLayoutOptions {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  buckets: PriorityBuckets;
  showInactiveRows: boolean;
  scrollTop: number;
  anchorEnvId: string | null;
  environmentCount: number;
}

function buildPreviewSection(
  tier: 'attention' | 'agent' | 'running',
  list: Environment[],
  width: number,
  cursorTop: number,
  sectionCount: number,
  measuredRowHeights: Record<string, number>,
  allRows: FleetVirtualRow[],
  envLocationById: Map<string, FleetEnvLocation>,
): { section: FleetSectionLayout; nextCursorTop: number } | null {
  if (list.length === 0) return null;
  const sectionTop = sectionCount > 0 ? cursorTop + FLEET_SECTION_GAP : cursorTop;
  const bodyTop = sectionTop + FLEET_SECTION_HEADER_HEIGHT + FLEET_SECTION_HEADER_GAP;
  const cols = computeFleetGridCols(tier, width);
  const rows: FleetVirtualRow[] = [];
  let relTop = 0;

  for (let i = 0; i < list.length; i += cols) {
    const chunk = list.slice(i, i + cols);
    const rowKey = `${tier}:row:${i}`;
    const estimatedHeight = estimateFleetRowHeight(tier, chunk, width, cols);
    const measured = measuredRowHeights[rowKey];
    const rowHeight = measured && measured > 0 ? Math.max(measured, estimatedHeight) : estimatedHeight;
    const row: FleetVirtualRow = {
      key: rowKey,
      tier,
      kind: 'grid',
      top: relTop,
      absTop: bodyTop + relTop,
      height: rowHeight,
      cols,
      envs: chunk,
    };
    rows.push(row);
    allRows.push(row);
    for (let c = 0; c < chunk.length; c += 1) {
      envLocationById.set(chunk[c]!.id, { tier, row, colIndex: c });
    }
    relTop += rowHeight;
    if (i + cols < list.length) relTop += FLEET_PREVIEW_ROW_GAP;
  }

  return {
    section: { tier, top: sectionTop, bodyTop, bodyHeight: relTop, cols, rows },
    nextCursorTop: bodyTop + relTop,
  };
}

function buildInactiveSection(
  list: Environment[],
  showInactiveRows: boolean,
  width: number,
  cursorTop: number,
  sectionCount: number,
  measuredRowHeights: Record<string, number>,
  allRows: FleetVirtualRow[],
  envLocationById: Map<string, FleetEnvLocation>,
): { section: FleetSectionLayout; nextCursorTop: number } | null {
  if (list.length === 0) return null;
  const sectionTop = sectionCount > 0 ? cursorTop + FLEET_SECTION_GAP : cursorTop;
  const bodyTop = sectionTop + FLEET_SECTION_HEADER_HEIGHT + (showInactiveRows ? FLEET_SECTION_HEADER_GAP : 0);
  const rows: FleetVirtualRow[] = [];
  let relTop = 0;

  if (showInactiveRows) {
    const compactEstimate = estimateCompactRowHeight(width);
    for (let i = 0; i < list.length; i += 1) {
      const env = list[i]!;
      const rowKey = `inactive:row:${env.id}`;
      const measured = measuredRowHeights[rowKey];
      const rowHeight = measured && measured > 0 ? Math.max(measured, compactEstimate) : compactEstimate;
      const row: FleetVirtualRow = {
        key: rowKey,
        tier: 'inactive',
        kind: 'compact',
        top: relTop,
        absTop: bodyTop + relTop,
        height: rowHeight,
        cols: 1,
        envs: [env],
      };
      rows.push(row);
      allRows.push(row);
      envLocationById.set(env.id, { tier: 'inactive', row, colIndex: 0 });
      relTop += rowHeight;
      if (i + 1 < list.length) relTop += FLEET_COMPACT_ROW_GAP;
    }
  }

  return {
    section: { tier: 'inactive', top: sectionTop, bodyTop, bodyHeight: relTop, cols: 1, rows },
    nextCursorTop: bodyTop + relTop,
  };
}

function computeMountedRows(
  allRows: readonly FleetVirtualRow[],
  clampedScrollTop: number,
  viewBottom: number,
): {
  nonOverscanVisibleIds: Set<string>;
  mountedRowsBySection: Map<BucketKey, FleetVirtualRow[]>;
  mountedEnvIds: Set<string>;
} {
  const nonOverscanVisibleIds = new Set<string>();
  const mountedRowsBySection = new Map<BucketKey, FleetVirtualRow[]>();
  const mountedEnvIds = new Set<string>();

  let firstVis = allRows.length;
  let lastVis = -1;
  for (let i = 0; i < allRows.length; i += 1) {
    const row = allRows[i]!;
    if (row.absTop + row.height > clampedScrollTop && row.absTop < viewBottom) {
      if (i < firstVis) firstVis = i;
      lastVis = i;
      for (const env of row.envs) nonOverscanVisibleIds.add(env.id);
    }
  }

  if (firstVis <= lastVis) {
    const startIdx = Math.max(0, firstVis - FLEET_OVERSCAN_ROWS);
    const endIdx = Math.min(allRows.length - 1, lastVis + FLEET_OVERSCAN_ROWS);
    for (let i = startIdx; i <= endIdx; i += 1) {
      const row = allRows[i]!;
      let bucketRows = mountedRowsBySection.get(row.tier);
      if (!bucketRows) {
        bucketRows = [];
        mountedRowsBySection.set(row.tier, bucketRows);
      }
      bucketRows.push(row);
      for (const env of row.envs) mountedEnvIds.add(env.id);
    }
  }

  return { nonOverscanVisibleIds, mountedRowsBySection, mountedEnvIds };
}

/**
 * 行级网格虚拟布局 Hook：
 * - 严格按当前容器宽度与视口高度计算偏移、真实可见集（不含 overscan）与挂载窗口；
 * - 动态回填虚拟行真实渲染高度（防 attention 多原因 / 窄宽按钮折行裁切）；
 * - 通过 IntersectionObserver 实时修正卡片几何可见性。
 */
export function useFleetVirtualLayout({
  scrollContainerRef,
  buckets,
  showInactiveRows,
  scrollTop,
  anchorEnvId,
  environmentCount,
}: UseFleetVirtualLayoutOptions) {
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: DEFAULT_FLEET_WIDTH,
    height: DEFAULT_FLEET_HEIGHT,
  });
  const [ioHiddenIds, setIoHiddenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [measuredRowHeights, setMeasuredRowHeights] = useState<Record<string, number>>({});

  // 监听滚动容器尺寸（同时监听 ResizeObserver 与 window resize，覆盖 100% / 200% 缩放与分栏拖拽）
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const syncSize = () => {
      const w = scroller.clientWidth > 0 ? scroller.clientWidth : DEFAULT_FLEET_WIDTH;
      const h = scroller.clientHeight > 0 ? scroller.clientHeight : DEFAULT_FLEET_HEIGHT;
      setViewportSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    syncSize();
    window.addEventListener('resize', syncSize);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
    observer?.observe(scroller);
    return () => {
      window.removeEventListener('resize', syncSize);
      observer?.disconnect();
    };
  }, [scrollContainerRef, environmentCount]);

  const virtualLayout = useMemo(() => {
    const width = viewportSize.width > 0 ? viewportSize.width : DEFAULT_FLEET_WIDTH;
    const height = viewportSize.height > 0 ? viewportSize.height : DEFAULT_FLEET_HEIGHT;
    const sections: FleetSectionLayout[] = [];
    const allRows: FleetVirtualRow[] = [];
    const envLocationById = new Map<string, FleetEnvLocation>();
    let cursorTop = FLEET_PADDING_TOP;

    for (const tier of ['attention', 'agent', 'running'] as const) {
      const built = buildPreviewSection(
        tier,
        buckets[tier],
        width,
        cursorTop,
        sections.length,
        measuredRowHeights,
        allRows,
        envLocationById,
      );
      if (built) {
        sections.push(built.section);
        cursorTop = built.nextCursorTop;
      }
    }

    const inactiveBuilt = buildInactiveSection(
      buckets.inactive,
      showInactiveRows,
      width,
      cursorTop,
      sections.length,
      measuredRowHeights,
      allRows,
      envLocationById,
    );
    if (inactiveBuilt) {
      sections.push(inactiveBuilt.section);
      cursorTop = inactiveBuilt.nextCursorTop;
    }

    const totalHeight = cursorTop + FLEET_PADDING_BOTTOM;
    const clampedScrollTop = Math.min(scrollTop, Math.max(0, totalHeight - height));
    const { nonOverscanVisibleIds, mountedRowsBySection, mountedEnvIds } = computeMountedRows(
      allRows,
      clampedScrollTop,
      clampedScrollTop + height,
    );

    // 若焦点/悬停锚点卡片位于虚拟窗口外，仅单独多挂载该 1 张卡片（<= 1）
    let anchorCard: { env: Environment; location: FleetEnvLocation } | null = null;
    if (anchorEnvId && !mountedEnvIds.has(anchorEnvId)) {
      const loc = envLocationById.get(anchorEnvId);
      const env = loc?.row.envs[loc.colIndex];
      if (loc && env) {
        anchorCard = { env, location: loc };
        mountedEnvIds.add(env.id);
      }
    }

    return {
      sections,
      mountedRowsBySection,
      nonOverscanVisibleIds,
      mountedEnvIds,
      envLocationById,
      anchorCard,
      defaultCols: computeFleetGridCols('running', width),
      clampedScrollTop,
      viewportHeight: height,
      viewportWidth: width,
    };
  }, [buckets, showInactiveRows, viewportSize, scrollTop, anchorEnvId, measuredRowHeights]);

  const mountedCardKeysSig = useMemo(
    () => Array.from(virtualLayout.mountedEnvIds).sort().join(','),
    [virtualLayout.mountedEnvIds],
  );

  // 动态回填虚拟行真实渲染高度（防 attention 多原因 / 窄宽按钮折行裁切）
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const rowEls = [...scroller.querySelectorAll<HTMLElement>('[data-slot="fleet-virtual-row"][data-virtual-row-key]')];
    if (rowEls.length === 0) return;
    const observer = new ResizeObserver((entries) => {
      const updates: Array<[string, number]> = [];
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const rowKey = el.dataset.virtualRowKey;
        if (!rowKey) continue;
        const measured = Math.ceil(el.offsetHeight || el.getBoundingClientRect().height);
        if (measured > 0) updates.push([rowKey, measured]);
      }
      if (updates.length === 0) return;
      setMeasuredRowHeights((prev) => {
        let next: Record<string, number> | null = null;
        for (const [key, height] of updates) {
          const existing = prev[key];
          if (existing === undefined || Math.abs(existing - height) >= 2) {
            if (!next) next = { ...prev };
            next[key] = height;
          }
        }
        return next ?? prev;
      });
    });
    for (const el of rowEls) observer.observe(el);
    return () => observer.disconnect();
  }, [scrollContainerRef, mountedCardKeysSig, viewportSize.width]);

  // 通过 IntersectionObserver 实时修正卡片几何可见性（overscan 行仍会被 nonOverscanVisibleIds 严格排除）
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const cardEls = [...scroller.querySelectorAll<HTMLElement>('[data-slot="fleet-card"][data-env-id]')];
    if (cardEls.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setIoHiddenIds((prev) => {
          let next: Set<string> | null = null;
          for (const entry of entries) {
            const envId = (entry.target as HTMLElement).dataset.envId;
            if (!envId) continue;
            const currentlyHidden = next ? next.has(envId) : prev.has(envId);
            const shouldHide = !entry.isIntersecting;
            if (shouldHide !== currentlyHidden) {
              if (!next) next = new Set(prev);
              if (shouldHide) next.add(envId);
              else next.delete(envId);
            }
          }
          return next ?? prev;
        });
      },
      { root: scroller, threshold: 0 },
    );
    for (const el of cardEls) observer.observe(el);
    return () => observer.disconnect();
  }, [scrollContainerRef, mountedCardKeysSig]);

  return { virtualLayout, mountedCardKeysSig, ioHiddenIds };
}

interface PendingRefreshState {
  payload: ReadonlyArray<string | PreviewRequest>;
  manual: boolean;
  mode?: PreviewCaptureMode;
}

function mergeThumbnailItems(
  prev: Record<string, EnvironmentThumbnailItem>,
  items: EnvironmentThumbnailItem[],
  allowedKeys: Map<string, string>,
): Record<string, EnvironmentThumbnailItem> {
  const next: Record<string, EnvironmentThumbnailItem> = {};
  for (const [key, entry] of Object.entries(prev)) {
    const envId = key.slice(0, key.indexOf(':'));
    const envStillAllowed = [...allowedKeys.keys()].some((k) => k.startsWith(`${envId}:`));
    if (allowedKeys.has(key) || (!key.endsWith(':agent') && envStillAllowed)) {
      next[key] = entry;
    }
  }
  for (const item of items) {
    if (
      item.skippedReason === 'WINDOW_HIDDEN' ||
      item.skippedReason === 'SUPERSEDED' ||
      item.skippedReason === 'BACKOFF'
    ) {
      continue;
    }
    const key = thumbCacheKey(item.envId, item.space);
    if (!allowedKeys.has(key)) continue;
    const expectedSig = allowedKeys.get(key) ?? '';
    const itemSig = itemPageKeySig(item);
    if (itemSig && expectedSig && itemSig !== expectedSig) {
      delete next[key];
      continue;
    }
    const existing = next[key];
    const existingSig = existing ? itemPageKeySig(existing) : '';
    const samePage = !itemSig || !existingSig || itemSig === existingSig;
    if (item.dataUrl) {
      next[key] = { ...item, consecutiveFailures: 0, stale: false, error: undefined, targetAbsentReason: undefined };
    } else if (shouldClearOnFailure(item)) {
      next[key] = {
        ...item,
        dataUrl: undefined,
        consecutiveFailures: (existing && samePage ? (existing.consecutiveFailures ?? 0) : 0) + 1,
        stale: true,
      };
    } else if (item.error && existing?.dataUrl && samePage) {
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
}

function buildCapturePlan(
  filter: FleetFilter,
  runningEnvs: Environment[],
  surfaceVisible: boolean,
  docHidden: boolean,
  nonOverscanVisibleIds: ReadonlySet<string>,
  ioHiddenIds: ReadonlySet<string>,
) {
  if (!surfaceVisible || docHidden) {
    return {
      planKey: 'hidden',
      payload: [] as ReadonlyArray<string | PreviewRequest>,
      count: 0,
      activeKeys: new Map<string, string>(),
    };
  }
  const isEnvInTrueViewport = (envId: string) => nonOverscanVisibleIds.has(envId) && !ioHiddenIds.has(envId);

  if (filter === 'agent') {
    const requests: PreviewRequest[] = [];
    const activeKeys = new Map<string, string>();
    for (const env of runningEnvs) {
      if (!isAgentOperating(env) || !isEnvInTrueViewport(env.id)) continue;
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
    return { planKey, payload: requests as ReadonlyArray<string | PreviewRequest>, count: requests.length, activeKeys };
  }

  const visibleRunning = runningEnvs.filter((env) => isEnvInTrueViewport(env.id));
  const ids = visibleRunning.map((env) => env.id).sort();
  const activeKeys = new Map<string, string>();
  for (const env of visibleRunning) {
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
}

function requestEntryToKey(entry: string | PreviewRequest, allowedKeys: Map<string, string>): string {
  if (typeof entry === 'string') {
    const personKey = thumbCacheKey(entry, 'person');
    return allowedKeys.has(personKey) ? personKey : thumbCacheKey(entry, 'agent');
  }
  const space = entry.purpose === 'agent-task' ? 'agent' : (entry.expectedSpace ?? 'person');
  return thumbCacheKey(entry.envId, space);
}

function pruneStaleThumbnails(
  prev: Record<string, EnvironmentThumbnailItem>,
  runningEnvs: Environment[],
): Record<string, EnvironmentThumbnailItem> {
  const liveKeys = new Map<string, string>();
  for (const env of runningEnvs) {
    for (const space of ['person', 'agent'] as const) {
      const target = resolveCardTarget(env, space === 'agent' ? 'agent' : 'all');
      if (target.space === space && !target.absentReason) {
        liveKeys.set(thumbCacheKey(env.id, space), target.keySig);
      }
    }
  }
  let changed = false;
  const next: Record<string, EnvironmentThumbnailItem> = {};
  for (const [key, item] of Object.entries(prev)) {
    const expectedSig = liveKeys.get(key);
    const itemSig = itemPageKeySig(item);
    if (expectedSig === undefined || (itemSig && expectedSig && itemSig !== expectedSig)) {
      changed = true;
      continue;
    }
    next[key] = item;
  }
  return changed ? next : prev;
}

interface UseFleetThumbnailQueueOptions {
  filter: FleetFilter;
  runningEnvs: Environment[];
  nonOverscanVisibleIds: ReadonlySet<string>;
  ioHiddenIds: ReadonlySet<string>;
  mountedRef: RefObject<boolean>;
}

/**
 * 缩略图队列刷新 Hook（F15 五重门控）：
 * surfaceVisible && 巡检页打开 && !docHidden && 筛选展开命中 && 视口真实可见（不含 overscan）。
 */
export function useFleetThumbnailQueue({
  filter,
  runningEnvs,
  nonOverscanVisibleIds,
  ioHiddenIds,
  mountedRef,
}: UseFleetThumbnailQueueOptions) {
  const [surfaceVisible, setSurfaceVisible] = useState<boolean>(() => !hasWindowSurfaceStateApi());
  const [docHidden, setDocHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  );
  const [thumbnails, setThumbnails] = useState<Record<string, EnvironmentThumbnailItem>>({});
  const [refreshing, setRefreshing] = useState(false);

  const surfaceVisibleRef = useRef(!hasWindowSurfaceStateApi());
  const surfaceInitializedRef = useRef(!hasWindowSurfaceStateApi());
  const pendingRestoreCatchupRef = useRef(false);
  const inFlightRef = useRef(false);
  const requestSeqRef = useRef(0);
  const pendingRefreshRef = useRef<PendingRefreshState | null>(null);

  // 订阅主进程原生窗口表面可见性（F15 五重门控之一）：首轮确认前不抢跑抓图 IPC，恢复可见时触发单轮补抓
  useEffect(() => {
    let active = true;
    let receivedPush = false;
    const applySurface = (nextSurfaceVisible: boolean) => {
      if (!active) return;
      const wasInitialized = surfaceInitializedRef.current;
      const wasVisible = surfaceVisibleRef.current;
      surfaceInitializedRef.current = true;
      surfaceVisibleRef.current = nextSurfaceVisible;
      setSurfaceVisible(nextSurfaceVisible);
      if (!nextSurfaceVisible) {
        pendingRefreshRef.current = null;
        pendingRestoreCatchupRef.current = false;
      } else if (wasInitialized && !wasVisible) {
        pendingRestoreCatchupRef.current = true;
      }
    };

    const unsub =
      typeof window !== 'undefined' && typeof hostEnvApi?.onWindowSurfaceState === 'function'
        ? hostEnvApi.onWindowSurfaceState((nextState) => {
            receivedPush = true;
            applySurface(Boolean(nextState.surfaceVisible));
          })
        : undefined;
    if (hasWindowSurfaceStateApi()) {
      void hostEnvApi
        .windowSurfaceState()
        .then((nextState) => {
          if (!receivedPush && nextState) applySurface(Boolean(nextState.surfaceVisible));
        })
        .catch((err) => {
          console.warn('[fleet-wall] windowSurfaceState failed:', err instanceof Error ? err.message : String(err));
        });
    }
    const onVisibility = () => {
      const hidden = document.hidden;
      setDocHidden(hidden);
      if (hidden) pendingRefreshRef.current = null;
      else pendingRestoreCatchupRef.current = true;
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      unsub?.();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const capturePlan = useMemo(
    () => buildCapturePlan(filter, runningEnvs, surfaceVisible, docHidden, nonOverscanVisibleIds, ioHiddenIds),
    [filter, runningEnvs, surfaceVisible, docHidden, nonOverscanVisibleIds, ioHiddenIds],
  );

  const latestActiveKeysRef = useRef<Map<string, string>>(capturePlan.activeKeys);
  const latestCapturePayloadRef = useRef<ReadonlyArray<string | PreviewRequest>>(capturePlan.payload);
  const captureOnceRef = useRef<
    (
      payload: ReadonlyArray<string | PreviewRequest>,
      options?: { manual?: boolean; mode?: PreviewCaptureMode },
    ) => Promise<void>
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
    setThumbnails((prev) => pruneStaleThumbnails(prev, runningEnvs));
  }

  useEffect(() => {
    return () => {
      pendingRefreshRef.current = null;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    latestActiveKeysRef.current = capturePlan.activeKeys;
    latestCapturePayloadRef.current = capturePlan.payload;
    if (capturePlan.count === 0) {
      pendingRefreshRef.current = null;
      if (surfaceInitializedRef.current && surfaceVisibleRef.current && !docHidden) {
        pendingRestoreCatchupRef.current = true;
      }
    }
  }, [capturePlan, docHidden]);

  const takePendingRefresh = useCallback((): PendingRefreshState | null => {
    const next = pendingRefreshRef.current;
    pendingRefreshRef.current = null;
    return next;
  }, []);

  const captureOnce = useCallback(
    async (
      payload: ReadonlyArray<string | PreviewRequest>,
      options?: { manual?: boolean; mode?: PreviewCaptureMode },
    ) => {
      if (payload.length === 0 || !mountedRef.current) return;
      if (!options?.manual && (!surfaceVisibleRef.current || document.hidden)) return;
      if (inFlightRef.current) {
        pendingRefreshRef.current = {
          payload,
          manual: Boolean(options?.manual) || Boolean(pendingRefreshRef.current?.manual),
          mode: options?.mode ?? pendingRefreshRef.current?.mode,
        };
        return;
      }
      pendingRefreshRef.current = null;
      inFlightRef.current = true;
      const seq = ++requestSeqRef.current;
      if (options?.manual && mountedRef.current) setRefreshing(true);
      try {
        const items = options?.manual
          ? await hostEnvApi.captureThumbnails(payload, { mode: 'user-manual-refresh' })
          : options?.mode
            ? await hostEnvApi.captureThumbnails(payload, { mode: options.mode })
            : await hostEnvApi.captureThumbnails(payload);
        if (!mountedRef.current || seq !== requestSeqRef.current || !Array.isArray(items)) return;
        setThumbnails((prev) => mergeThumbnailItems(prev, items, latestActiveKeysRef.current));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn('[fleet-wall] captureThumbnails failed:', message);
        if (mountedRef.current && seq === requestSeqRef.current) {
          const allowedKeys = latestActiveKeysRef.current;
          const requestedKeys = payload.map((entry) => requestEntryToKey(entry, allowedKeys));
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
              if (typeof entry === 'string') {
                return (
                  allowedKeys.has(thumbCacheKey(entry, 'person')) ||
                  [...allowedKeys.keys()].some((k) => k.startsWith(`${entry}:`))
                );
              }
              return allowedKeys.has(requestEntryToKey(entry, allowedKeys));
            })
          : [];
        if (
          mountedRef.current &&
          pending &&
          validPending.length > 0 &&
          (pending.manual || (surfaceVisibleRef.current && !document.hidden))
        ) {
          if (options?.manual && !pending.manual) setRefreshing(false);
          void captureOnceRef.current(validPending, { manual: pending.manual, mode: pending.mode });
        } else if (options?.manual && mountedRef.current) {
          setRefreshing(false);
        }
      }
    },
    [mountedRef, takePendingRefresh],
  );

  useEffect(() => {
    captureOnceRef.current = captureOnce;
  }, [captureOnce]);

  const capturePlanKey = capturePlan.planKey;
  const hasCaptureTargets = capturePlan.count > 0;
  useEffect(() => {
    if (!surfaceVisible || docHidden || !hasCaptureTargets) return;
    let cancelled = false;
    const isRestore = pendingRestoreCatchupRef.current;
    pendingRestoreCatchupRef.current = false;

    const pull = (explicitMode?: PreviewCaptureMode) => {
      const payload = latestCapturePayloadRef.current;
      if (cancelled || !surfaceVisibleRef.current || document.hidden || payload.length === 0) return;
      void captureOnce(payload, explicitMode ? { mode: explicitMode } : undefined);
    };

    pull(isRestore ? 'auto-poll' : undefined);
    const timer = window.setInterval(() => pull(), REFRESH_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [capturePlanKey, hasCaptureTargets, captureOnce, surfaceVisible, docHidden]);

  const handleManualRefresh = useCallback(async () => {
    await captureOnce(capturePlan.payload, { manual: true, mode: 'user-manual-refresh' });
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
          { manual: true, mode: 'user-manual-refresh' },
        );
        return;
      }
      void captureOnce([env.id], { manual: true, mode: 'user-manual-refresh' });
    },
    [captureOnce],
  );

  return { thumbnails, refreshing, captureCount: capturePlan.count, handleManualRefresh, handleRetryCard };
}
