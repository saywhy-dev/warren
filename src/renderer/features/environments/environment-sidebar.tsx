import { toast } from 'sonner';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from 'react';
import { ActionTooltip } from '@/components/action-tooltip';
import { Icon } from '@/components/icons';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { IconButton } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { Sidebar, SidebarContent, SidebarFooter, SidebarHeader, SidebarInput } from '@/components/ui/sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import { StatusDot, type StatusDotTone } from '@/components/ui/status-dot';
import { getEnvIdentity } from '@/lib/env-identity';
import { formatMemoryKb } from '@/lib/format';
import { formatUiError } from '@/lib/labels';
import type { PluginBadgeSnapshot } from '@/lib/plugin-badges';
import type { PluginEnvAction, PluginRailPage } from '@/lib/plugin-sdk-types';
import { cn, isImeEvent } from '@/lib/utils';
import type { SettingsSection, StageRoute } from '@/state/navigation-store';
import { controlRingFocusClass, listItemInteractiveClass } from '@/theme/surface';
import { redactProxyUrl, redactUrl } from '@shared/redact';
import type { Environment, Group, MemorySnapshot, OverlayFormValues } from '@shared/types';
import { GROUP_NAME_MAX } from '@shared/validation';
import { SidebarEnvRow } from './sidebar-env-row';
import { SidebarGroupHeader } from './sidebar-group-header';
import { SidebarLoadError } from './sidebar-load-error';
import { openEnvironmentContextMenu, openGroupContextMenu } from './sidebar-menus';
import { hostEnvApi } from '@/lib/host-bridge';

const DRAG_CLASS = 'select-none [app-region:drag] [-webkit-app-region:drag]';
const NO_DRAG_CLASS = '[app-region:no-drag] [-webkit-app-region:no-drag]';

async function createGroup(): Promise<void> {
  const values = await hostEnvApi.openOverlay<OverlayFormValues>({
    kind: 'form',
    title: '新建分组',
    description: '分组只影响侧栏的组织方式，不影响运行时。',
    submitLabel: '创建',
    fields: [
      { type: 'text', key: 'name', label: '分组名', placeholder: '生产', required: true, maxLength: GROUP_NAME_MAX },
    ],
  });
  const name = typeof values?.name === 'string' ? values.name.trim() : '';
  if (!name) return;
  try {
    await hostEnvApi.groupCreate(name);
  } catch (error) {
    toast.error('新建分组失败', { description: formatUiError(error) });
  }
}

export interface EnvironmentSidebarHandle {
  scrollToEnv: (id: string) => void;
}

interface Props {
  environments: Environment[];
  groups: Group[];
  selected?: string;
  /** 首屏数据是否已从主进程拉回；false 时展示轻量占位而非误报「还没有环境」。 */
  ready?: boolean;
  /** 环境列表加载失败时的错误说明；列表为空时优先展示错误态而非「还没有环境」。 */
  loadError?: string;
  /** 加载失败时点击「重试」回调。 */
  onRetryLoad?: () => void;
  /** 当前右侧舞台路由，用于高亮底部全局导航 Dock。 */
  activeRoute?: StageRoute;
  railPages?: PluginRailPage[];
  activePluginPage?: PluginRailPage;
  onSelect: (id: string) => void;
  onStart: (id: string) => void;
  onStop: (id: string) => void;
  onHibernate?: (id: string) => void;
  onTogglePin?: (id: string, pinned: boolean, name?: string) => void;
  onClearCache?: (id: string) => void;
  onRemove: (id: string) => void;
  onTakeover: (id: string) => void;
  onRelease: (id: string) => void;
  onOpenCommandBar?: () => void;
  onToggleFleetWall?: () => void;
  onOpenPluginPage?: (pluginId: string, surfaceId: string) => void;
  onOpenSettings?: (section?: SettingsSection) => void;
  pluginActions?: PluginEnvAction[];
  onRunPluginAction?: (pluginId: string, command: string, environmentId: string) => void;
  pluginBadges?: PluginBadgeSnapshot;
  /** 62px 紧凑图标轨道态。 */
  compact?: boolean;
  searchFocusToken?: number;
  onExpandFromCompact?: () => void;
  onToggleCompact?: () => void;
  onRenameGroup: (id: string, name: string) => void;
  onRemoveGroup: (id: string) => void;
  onToggleGroup: (id: string, collapsed: boolean) => void;
  onMoveToGroup: (environmentId: string, groupId: string | undefined) => void;
  controlRef?: RefObject<EnvironmentSidebarHandle | null>;
  scrollToEnvId?: string;
}

const UNGROUPED = '__ungrouped__';
const UNGROUPED_COLLAPSED_KEY = 'warren.sidebar.ungroupedCollapsed';
const DEFAULT_SIDEBAR_VIEWPORT_HEIGHT = 640;
const SIDEBAR_OVERSCAN_ROWS = 6;
const SIDEBAR_GROUP_HEADER_HEIGHT = 32;
const SIDEBAR_ENV_ROW_HEIGHT = 48;
const SIDEBAR_COMPACT_ENV_ROW_HEIGHT = 44;
const SIDEBAR_EMPTY_GROUP_HEIGHT = 28;
const DRAG_ENV_MIME = 'text/warren-env-id';

function readUngroupedCollapsed(): boolean {
  try {
    return window.localStorage.getItem(UNGROUPED_COLLAPSED_KEY) === '1';
  } catch (error) {
    console.warn('[sidebar] 读取未分组折叠状态失败:', error instanceof Error ? error.message : String(error));
    return false;
  }
}

interface Bucket {
  key: string;
  group?: Group;
  environments: Environment[];
  allEnvironments: Environment[];
  runningCount: number;
}

type SidebarLogicalRow =
  | {
      kind: 'group-header';
      key: string;
      bucketKey: string;
      group?: Group;
      title: string;
      count: number;
      runningCount: number;
      collapsed: boolean;
      allEnvs: Environment[];
      top: number;
      height: number;
    }
  | {
      kind: 'env';
      key: string;
      envId: string;
      env: Environment;
      bucketKey: string;
      groupId?: string;
      top: number;
      height: number;
    }
  | {
      kind: 'empty-group';
      key: string;
      bucketKey: string;
      groupId?: string;
      top: number;
      height: number;
    };

function matchesSidebarQuery(env: Environment, lowerQuery: string, groupName?: string): boolean {
  if (!lowerQuery) return true;
  if (env.id.toLowerCase().includes(lowerQuery)) return true;
  if (env.name.toLowerCase().includes(lowerQuery)) return true;
  if (groupName && groupName.toLowerCase().includes(lowerQuery)) return true;
  if (env.title && env.title.toLowerCase().includes(lowerQuery)) return true;
  if (env.proxy && redactProxyUrl(env.proxy).toLowerCase().includes(lowerQuery)) return true;
  if (env.currentUrl && redactUrl(env.currentUrl).toLowerCase().includes(lowerQuery)) return true;
  return false;
}

/** 单次 O(N) 遍历完成搜索过滤、分组分桶、组内排序与运行计数（彻底消灭 G × N 重复 filter）。 */
function buildBucketsSinglePass(
  environments: readonly Environment[],
  groups: readonly Group[],
  query: string,
): { buckets: Bucket[]; runningTotal: number; matchedCount: number } {
  const lowerQuery = query.trim().toLowerCase();
  const hasQuery = lowerQuery.length > 0;
  const groupNameById = new Map<string, string>();
  const filteredByGroup = new Map<string, Environment[]>();
  const allByGroup = new Map<string, Environment[]>();
  const runningByGroup = new Map<string, number>();
  for (const group of groups) {
    groupNameById.set(group.id, group.name);
    filteredByGroup.set(group.id, []);
    allByGroup.set(group.id, []);
    runningByGroup.set(group.id, 0);
  }
  const filteredOrphans: Environment[] = [];
  const allOrphans: Environment[] = [];
  let orphanRunning = 0;
  let runningTotal = 0;
  let matchedCount = 0;

  for (const env of environments) {
    const isRunning = env.status === 'running';
    if (isRunning) runningTotal += 1;

    const bucketList = env.groupId ? allByGroup.get(env.groupId) : undefined;
    if (bucketList) {
      bucketList.push(env);
    } else {
      allOrphans.push(env);
    }

    const groupName = env.groupId ? groupNameById.get(env.groupId) : undefined;
    if (!matchesSidebarQuery(env, lowerQuery, groupName)) continue;
    matchedCount += 1;

    const targetGroupId = env.groupId && filteredByGroup.has(env.groupId) ? env.groupId : undefined;
    if (targetGroupId) {
      filteredByGroup.get(targetGroupId)!.push(env);
      if (isRunning) runningByGroup.set(targetGroupId, (runningByGroup.get(targetGroupId) ?? 0) + 1);
    } else {
      filteredOrphans.push(env);
      if (isRunning) orphanRunning += 1;
    }
  }

  const buckets: Bucket[] = [];
  for (const group of groups) {
    const list = filteredByGroup.get(group.id)!;
    if (list.length > 1) list.sort((a, b) => a.order - b.order);
    if (!hasQuery || list.length > 0) {
      buckets.push({
        key: group.id,
        group,
        environments: list,
        allEnvironments: allByGroup.get(group.id)!,
        runningCount: runningByGroup.get(group.id) ?? 0,
      });
    }
  }

  if (filteredOrphans.length > 1) filteredOrphans.sort((a, b) => a.order - b.order);
  if (filteredOrphans.length > 0) {
    buckets.push({
      key: UNGROUPED,
      environments: filteredOrphans,
      allEnvironments: allOrphans,
      runningCount: orphanRunning,
    });
  }

  return { buckets, runningTotal, matchedCount };
}

function findFirstVisibleRowIndex(rows: readonly SidebarLogicalRow[], viewportTop: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  let ans = rows.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const row = rows[mid]!;
    if (row.top + row.height > viewportTop) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function findLastVisibleRowIndex(rows: readonly SidebarLogicalRow[], viewportBottom: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.top < viewportBottom) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function dockItemClass(active: boolean, wrap = false): string {
  return cn(
    controlRingFocusClass,
    'inline-flex h-[var(--control-height-icon)] items-center justify-center gap-1 rounded-[var(--control-radius)] border px-1.5 text-xs transition-none select-none',
    wrap ? 'min-w-0 flex-1 basis-[calc(50%-2px)]' : 'min-w-0 flex-1 basis-0',
    active
      ? 'border-surface-selected-border bg-surface-selected font-medium text-foreground'
      : 'border-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground',
  );
}

function compactDockItemClass(active: boolean): string {
  return cn(
    controlRingFocusClass,
    'relative inline-flex size-8 items-center justify-center rounded-[var(--control-radius)] border transition-none',
    active
      ? 'border-surface-selected-border bg-surface-selected text-foreground'
      : 'border-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground',
  );
}

export function EnvironmentSidebar({
  environments,
  groups,
  selected,
  ready = true,
  loadError,
  onRetryLoad,
  activeRoute = 'environments',
  railPages = [],
  activePluginPage,
  onSelect,
  onStart,
  onStop,
  onHibernate,
  onTogglePin,
  onClearCache,
  onRemove,
  onTakeover,
  onRelease,
  onOpenCommandBar,
  onToggleFleetWall,
  onOpenPluginPage,
  onOpenSettings,
  pluginActions = [],
  onRunPluginAction,
  pluginBadges,
  compact = false,
  searchFocusToken = 0,
  onExpandFromCompact,
  onToggleCompact,
  onRenameGroup,
  onRemoveGroup,
  onToggleGroup,
  onMoveToGroup,
  controlRef,
  scrollToEnvId,
}: Props) {
  const [query, setQuery] = useState('');
  const [memorySnap, setMemorySnap] = useState<MemorySnapshot | null>(null);
  const [ungroupedCollapsed, setUngroupedCollapsed] = useState<boolean>(readUngroupedCollapsed);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_SIDEBAR_VIEWPORT_HEIGHT);
  const [focusedEnvId, setFocusedEnvId] = useState<string | null>(null);
  const [dragEnvId, setDragEnvId] = useState<string | null>(null);
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);
  const [pendingFocusVersion, setPendingFocusVersion] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const sidebarRootRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const focusedEnvIdRef = useRef<string | null>(null);
  const pendingFocusEnvIdRef = useRef<string | null>(null);
  const pendingScrollTargetRef = useRef<{ envId: string; focusAfter: boolean } | null>(null);
  const prevVisibleEnvIdsRef = useRef<string[]>([]);
  const lastScrollToEnvIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    try {
      window.localStorage.setItem(UNGROUPED_COLLAPSED_KEY, ungroupedCollapsed ? '1' : '0');
    } catch (error) {
      console.warn('[sidebar] 保存未分组折叠状态失败:', error instanceof Error ? error.message : String(error));
    }
  }, [ungroupedCollapsed]);

  useEffect(() => {
    if (!searchFocusToken || compact) return;
    const frame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [searchFocusToken, compact]);

  // 左环境轨永久可见，仅在窗口隐藏到后台时暂停 15s 内存采样
  useEffect(() => {
    if (typeof window === 'undefined' || !hostEnvApi?.memorySnapshot) return;
    let active = true;
    const pull = () => {
      if (document.hidden) return;
      void hostEnvApi
        .memorySnapshot()
        .then((snap) => {
          if (active && snap) setMemorySnap(snap);
        })
        .catch((error) => {
          console.debug('[sidebar] 后台采样内存快照跳过:', error instanceof Error ? error.message : String(error));
        });
    };
    pull();
    const timer = window.setInterval(pull, 15_000);
    const onVisibility = () => {
      if (!document.hidden) pull();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const openMemoryQuickPopover = (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    void hostEnvApi.openPopover({
      id: 'memory-quick',
      anchorRect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      size: { width: 340, height: 312 },
      placement: 'top-start',
      focusable: true,
      props: {},
    });
  };

  const memoryTone: StatusDotTone =
    memorySnap?.pressure === 'high' ? 'error' : memorySnap?.pressure === 'elevated' ? 'warning' : 'idle';
  const memoryStatusText = memorySnap ? (memorySnap.pressure === 'normal' ? '内存正常' : '内存偏高') : '内存';

  const hasEnvs = environments.length > 0;
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const syncSize = () => {
      if (scroller.clientHeight > 0) {
        const nextHeight = scroller.clientHeight;
        setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      }
    };
    syncSize();
    window.addEventListener('resize', syncSize);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
    observer?.observe(scroller);
    return () => {
      window.removeEventListener('resize', syncSize);
      observer?.disconnect();
    };
  }, [compact, hasEnvs]);

  const selectedEnv = selected ? environments.find((env) => env.id === selected) : undefined;
  const cornerGlowStyle = selectedEnv
    ? ({ '--env-rail-glow-hue': String(getEnvIdentity(selectedEnv.id, selectedEnv.name).hue) } as CSSProperties)
    : undefined;

  const hasQuery = query.trim().length > 0;
  const {
    buckets: visibleBuckets,
    runningTotal: runningCount,
    matchedCount,
  } = useMemo(() => buildBucketsSinglePass(environments, groups, query), [environments, groups, query]);

  // 扁平化逻辑行数组与精确偏移表：折叠分组直接跳过子项
  const { logicalRows, envIndexById, visibleEnvIds, totalHeight } = useMemo(() => {
    const rows: SidebarLogicalRow[] = [];
    const indexMap = new Map<string, number>();
    const envIds: string[] = [];
    let top = 0;

    for (const bucket of visibleBuckets) {
      const group = bucket.group;
      const isCollapsedSetting = group ? group.collapsed : ungroupedCollapsed;
      const forceExpandForSearch = hasQuery && bucket.environments.length > 0;
      const collapsed = !compact && isCollapsedSetting && !forceExpandForSearch;

      if (!compact) {
        rows.push({
          kind: 'group-header',
          key: `group:${bucket.key}`,
          bucketKey: bucket.key,
          group,
          title: group?.name ?? '未分组',
          count: bucket.environments.length,
          runningCount: bucket.runningCount,
          collapsed,
          allEnvs: bucket.allEnvironments,
          top,
          height: SIDEBAR_GROUP_HEADER_HEIGHT,
        });
        top += SIDEBAR_GROUP_HEADER_HEIGHT;
      }

      if (collapsed) continue;

      const rowHeight = compact ? SIDEBAR_COMPACT_ENV_ROW_HEIGHT : SIDEBAR_ENV_ROW_HEIGHT;
      for (const env of bucket.environments) {
        indexMap.set(env.id, rows.length);
        envIds.push(env.id);
        rows.push({
          kind: 'env',
          key: `env:${env.id}`,
          envId: env.id,
          env,
          bucketKey: bucket.key,
          groupId: group?.id,
          top,
          height: rowHeight,
        });
        top += rowHeight;
      }

      if (!compact && bucket.environments.length === 0) {
        rows.push({
          kind: 'empty-group',
          key: `empty:${bucket.key}`,
          bucketKey: bucket.key,
          groupId: group?.id,
          top,
          height: SIDEBAR_EMPTY_GROUP_HEIGHT,
        });
        top += SIDEBAR_EMPTY_GROUP_HEIGHT;
      }
    }

    return { logicalRows: rows, envIndexById: indexMap, visibleEnvIds: envIds, totalHeight: top };
  }, [visibleBuckets, ungroupedCollapsed, hasQuery, compact]);

  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_SIDEBAR_VIEWPORT_HEIGHT;
  const maxScrollTop = Math.max(0, totalHeight - effectiveViewportHeight);
  const clampedScrollTop = Math.min(scrollTop, maxScrollTop);

  const visibleRange = useMemo(() => {
    if (logicalRows.length === 0) return { startIdx: 0, endIdx: -1, indices: [] as number[] };
    const firstVisible = findFirstVisibleRowIndex(logicalRows, clampedScrollTop);
    const lastVisible = findLastVisibleRowIndex(logicalRows, clampedScrollTop + effectiveViewportHeight);
    if (firstVisible > lastVisible) return { startIdx: 0, endIdx: -1, indices: [] as number[] };

    const startIdx = Math.max(0, firstVisible - SIDEBAR_OVERSCAN_ROWS);
    const endIdx = Math.min(logicalRows.length - 1, lastVisible + SIDEBAR_OVERSCAN_ROWS);
    const indices: number[] = [];
    for (let i = startIdx; i <= endIdx; i += 1) {
      indices.push(i);
    }

    // 最多额外保留 1 个当前键盘焦点或拖拽锚点行，保证视口外交互不断裂
    const anchorEnvId = dragEnvId ?? focusedEnvId;
    if (anchorEnvId) {
      const anchorIdx = envIndexById.get(anchorEnvId);
      if (anchorIdx !== undefined && (anchorIdx < startIdx || anchorIdx > endIdx)) {
        if (anchorIdx < startIdx) indices.unshift(anchorIdx);
        else indices.push(anchorIdx);
      }
    }

    return { startIdx, endIdx, indices };
  }, [logicalRows, clampedScrollTop, effectiveViewportHeight, dragEnvId, focusedEnvId, envIndexById]);

  const scrollToEnv = useCallback(
    (envId: string, focusAfter = false) => {
      const rowIdx = envIndexById.get(envId);
      if (rowIdx === undefined) {
        const env = environments.find((item) => item.id === envId);
        if (env) {
          const lowerQuery = query.trim().toLowerCase();
          if (lowerQuery && !matchesSidebarQuery(env, lowerQuery)) {
            pendingScrollTargetRef.current = null;
            return;
          }
          // 保留待滚动目标：分组展开并重建 logicalRows 后由 effect 完成滚入视口与聚焦
          pendingScrollTargetRef.current = { envId, focusAfter };
          const knownGroup = env.groupId ? groups.find((group) => group.id === env.groupId) : undefined;
          if (knownGroup) {
            if (knownGroup.collapsed) onToggleGroup(knownGroup.id, false);
          } else if (ungroupedCollapsed) {
            setUngroupedCollapsed(false);
          }
        }
        return;
      }
      pendingScrollTargetRef.current = null;
      const row = logicalRows[rowIdx]!;
      let nextTop = clampedScrollTop;
      if (row.top < clampedScrollTop) {
        nextTop = row.top;
      } else if (row.top + row.height > clampedScrollTop + effectiveViewportHeight) {
        nextTop = Math.max(0, row.top + row.height - effectiveViewportHeight);
      }
      if (scrollContainerRef.current && scrollContainerRef.current.scrollTop !== nextTop) {
        scrollContainerRef.current.scrollTop = nextTop;
      }
      if (nextTop !== scrollTop) {
        setScrollTop(nextTop);
      }
      if (focusAfter) {
        focusedEnvIdRef.current = envId;
        setFocusedEnvId(envId);
        pendingFocusEnvIdRef.current = envId;
        setPendingFocusVersion((v) => v + 1);
      }
    },
    [
      envIndexById,
      environments,
      groups,
      ungroupedCollapsed,
      query,
      logicalRows,
      clampedScrollTop,
      effectiveViewportHeight,
      scrollTop,
      onToggleGroup,
    ],
  );

  useImperativeHandle(controlRef, () => ({ scrollToEnv: (id: string) => scrollToEnv(id, true) }), [scrollToEnv]);

  useEffect(() => {
    const pending = pendingScrollTargetRef.current;
    if (!pending) return;
    if (!envIndexById.has(pending.envId)) {
      if (!environments.some((item) => item.id === pending.envId)) {
        pendingScrollTargetRef.current = null;
      }
      return;
    }
    pendingScrollTargetRef.current = null;
    scrollToEnv(pending.envId, pending.focusAfter);
  }, [envIndexById, environments, scrollToEnv]);

  useEffect(() => {
    if (!scrollToEnvId || scrollToEnvId === lastScrollToEnvIdRef.current) return;
    lastScrollToEnvIdRef.current = scrollToEnvId;
    const frame = window.requestAnimationFrame(() => scrollToEnv(scrollToEnvId, false));
    return () => window.cancelAnimationFrame(frame);
  }, [scrollToEnvId, scrollToEnv]);

  useEffect(() => {
    const targetId = pendingFocusEnvIdRef.current;
    if (!targetId) return;
    const scroller = scrollContainerRef.current;
    const escaped = CSS.escape(targetId);
    const btn = scroller?.querySelector<HTMLElement>(
      `[data-env-id="${escaped}"] [data-slot="list-row-main"], [data-env-id="${escaped}"] [data-slot="sidebar-compact-env"], [data-env-id="${escaped}"] button`,
    );
    if (btn) {
      pendingFocusEnvIdRef.current = null;
      btn.focus({ preventScroll: true });
    }
  }, [pendingFocusVersion, visibleRange.indices]);

  // 焦点守护：当前聚焦环境被移除、移走或所在分组折叠导致节点卸载掉回 document.body 时，迁移到相邻可见行或搜索框/新建按钮
  useEffect(() => {
    const prevIds = prevVisibleEnvIdsRef.current;
    prevVisibleEnvIdsRef.current = visibleEnvIds;
    const currentFocusedId = focusedEnvIdRef.current;
    if (!currentFocusedId || envIndexById.has(currentFocusedId)) return;
    if (pendingScrollTargetRef.current?.envId === currentFocusedId) return;
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body && activeEl !== document.documentElement) return;

    const prevIndex = prevIds.indexOf(currentFocusedId);
    const nextId =
      visibleEnvIds.length > 0 ? visibleEnvIds[Math.min(Math.max(prevIndex, 0), visibleEnvIds.length - 1)] : undefined;
    if (nextId) {
      const escaped = CSS.escape(nextId);
      const nextEl = scrollContainerRef.current?.querySelector<HTMLElement>(
        `[data-env-id="${escaped}"] [data-slot="list-row-main"], [data-env-id="${escaped}"] [data-slot="sidebar-compact-env"], [data-env-id="${escaped}"] button`,
      );
      if (nextEl) {
        focusedEnvIdRef.current = nextId;
        nextEl.focus({ preventScroll: true });
        return;
      }
      const nextRowIdx = envIndexById.get(nextId);
      if (nextRowIdx !== undefined) {
        const nextRow = logicalRows[nextRowIdx]!;
        focusedEnvIdRef.current = nextId;
        pendingFocusEnvIdRef.current = nextId;
        if (scrollContainerRef.current) {
          const nextTop = Math.max(0, nextRow.top);
          scrollContainerRef.current.scrollTop = nextTop;
          window.requestAnimationFrame(() => {
            const targetBtn = scrollContainerRef.current?.querySelector<HTMLElement>(
              `[data-env-id="${escaped}"] [data-slot="list-row-main"], [data-env-id="${escaped}"] [data-slot="sidebar-compact-env"], [data-env-id="${escaped}"] button`,
            );
            if (targetBtn) {
              pendingFocusEnvIdRef.current = null;
              targetBtn.focus({ preventScroll: true });
            }
          });
        }
        return;
      }
    }

    focusedEnvIdRef.current = null;
    if (searchInputRef.current && searchInputRef.current.isConnected) {
      searchInputRef.current.focus();
      return;
    }
    const fallback = sidebarRootRef.current?.querySelector<HTMLElement>(
      '[data-slot="sidebar-create-env"], [data-slot="sidebar-compact-search"]',
    );
    fallback?.focus();
  }, [visibleEnvIds, envIndexById, logicalRows, compact]);

  const handleViewportKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeEvent(event)) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const activeTarget = event.target as HTMLElement | null;
    if (activeTarget?.closest('input, textarea')) return;

    const currentEnvId = activeTarget?.closest<HTMLElement>('[data-env-id]')?.dataset.envId ?? focusedEnvId ?? selected;
    const envIndices: number[] = [];
    for (let i = 0; i < logicalRows.length; i += 1) {
      if (logicalRows[i]!.kind === 'env') envIndices.push(i);
    }
    if (envIndices.length === 0) return;

    const currentRowIdx = currentEnvId ? (envIndexById.get(currentEnvId) ?? -1) : -1;
    const pos = envIndices.indexOf(currentRowIdx);
    const nextPos =
      pos === -1
        ? event.key === 'ArrowDown'
          ? 0
          : envIndices.length - 1
        : event.key === 'ArrowDown'
          ? Math.min(envIndices.length - 1, pos + 1)
          : Math.max(0, pos - 1);
    const targetRow = logicalRows[envIndices[nextPos]!];
    if (targetRow && targetRow.kind === 'env') {
      event.preventDefault();
      scrollToEnv(targetRow.envId, true);
    }
  };

  const handleRowDragStart = (event: DragEvent, envId: string) => {
    setDragEnvId(envId);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(DRAG_ENV_MIME, envId);
    event.dataTransfer.setData('text/plain', envId);
  };

  const handleRowDragEnd = () => {
    setDragEnvId(null);
    setDropTargetKey(null);
  };

  const handleBucketDragOver = (event: DragEvent, bucketKey: string) => {
    if (!dragEnvId && !event.dataTransfer.types.includes(DRAG_ENV_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dropTargetKey !== bucketKey) setDropTargetKey(bucketKey);
  };

  const handleBucketDrop = (event: DragEvent, groupId: string | undefined) => {
    event.preventDefault();
    const envId = event.dataTransfer.getData(DRAG_ENV_MIME) || dragEnvId;
    setDragEnvId(null);
    setDropTargetKey(null);
    if (!envId) return;
    onMoveToGroup(envId, groupId);
  };

  const fleetActive = activeRoute === 'fleet';
  const settingsActive = activeRoute === 'settings';
  const dockWrap = railPages.length > 2;

  return (
    <Sidebar
      ref={sidebarRootRef}
      collapsible="none"
      className="relative h-full w-full min-w-0 overflow-hidden bg-sidebar"
      data-collapsed={compact ? 'true' : 'false'}
      data-compact={compact ? 'true' : 'false'}
    >
      {/* 顶角微光晕：随当前选中环境身份色相极柔和变化，0.1s 辨识环境 */}
      {cornerGlowStyle && (
        <div
          aria-hidden
          data-slot="env-rail-corner-glow"
          style={cornerGlowStyle}
          className="env-rail-corner-glow pointer-events-none absolute inset-x-0 top-0 z-0 h-44"
        />
      )}

      {/* 顶部窗口区：承接 macOS hiddenInset 红绿灯安全留白与可拖拽区域 */}
      <div
        data-slot="sidebar-window-bar"
        className={cn(
          'relative z-[1] flex h-[var(--shell-top-row-height)] w-full shrink-0 items-center',
          compact ? 'justify-center px-1' : 'justify-end gap-0.5 px-2',
          DRAG_CLASS,
        )}
      >
        {!compact && (onToggleFleetWall || onToggleCompact) && (
          <div className={cn('flex items-center gap-0.5', NO_DRAG_CLASS)}>
            {onToggleFleetWall && (
              <ActionTooltip label="实时巡检墙" shortcut="⌘E" side="bottom">
                <IconButton
                  variant={fleetActive ? 'secondary' : 'ghost'}
                  data-slot="fleet-wall-trigger"
                  data-active={fleetActive ? 'true' : undefined}
                  aria-label="实时巡检墙"
                  aria-pressed={fleetActive}
                  className={cn(fleetActive && 'border-surface-selected-border bg-surface-selected text-foreground')}
                  onClick={onToggleFleetWall}
                >
                  <Icon name="Desktop" />
                </IconButton>
              </ActionTooltip>
            )}
            {onToggleCompact && (
              <ActionTooltip label="收起为图标轨" shortcut="⌘B" side="bottom">
                <IconButton
                  variant="ghost"
                  data-slot="sidebar-toggle"
                  aria-label="收起为图标轨"
                  aria-expanded
                  onClick={onToggleCompact}
                >
                  <Icon name="PanelLeftClose" />
                </IconButton>
              </ActionTooltip>
            )}
          </div>
        )}
      </div>

      <SidebarHeader
        className={cn(
          'relative z-[1] flex shrink-0 items-center py-0',
          compact
            ? 'h-auto flex-col justify-center gap-1.5 px-1.5 pb-1.5'
            : 'h-[var(--shell-address-row-height)] flex-row px-2',
        )}
      >
        {compact ? (
          <div className="flex w-full flex-col items-center justify-center gap-1">
            {onToggleFleetWall && (
              <ActionTooltip label="实时巡检墙" shortcut="⌘E" side="right">
                <IconButton
                  variant={fleetActive ? 'secondary' : 'ghost'}
                  size="icon"
                  data-slot="fleet-wall-trigger"
                  data-active={fleetActive ? 'true' : undefined}
                  aria-label="实时巡检墙"
                  aria-pressed={fleetActive}
                  className={cn(
                    'size-8',
                    fleetActive && 'border-surface-selected-border bg-surface-selected text-foreground',
                  )}
                  onClick={onToggleFleetWall}
                >
                  <Icon name="Desktop" />
                </IconButton>
              </ActionTooltip>
            )}
            <ActionTooltip label="展开并搜索环境" side="right">
              <IconButton
                variant="ghost"
                size="icon-md"
                data-slot="sidebar-compact-search"
                aria-label="展开并搜索环境"
                className="rounded-full bg-control text-muted-foreground hover:bg-control-active hover:text-foreground"
                onClick={onExpandFromCompact ?? onToggleCompact}
              >
                <Icon name="Search" />
              </IconButton>
            </ActionTooltip>
          </div>
        ) : (
          <div className="flex w-full items-center gap-1.5">
            <div className="@container relative min-w-0 flex-1">
              <Icon
                name="Search"
                className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <SidebarInput
                ref={searchInputRef}
                size="md"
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
                placeholder="搜索环境…"
                aria-label="搜索环境"
                className={cn(
                  'h-[var(--control-size-md)] rounded-full border-0 bg-control pl-8 text-[13px] shadow-none hover:bg-control-active focus-visible:bg-control-active focus-visible:[box-shadow:inset_0_0_0_1px_var(--border-grouped)]',
                  query ? 'pr-7' : 'pr-3 @[146px]:pr-12',
                )}
              />
              {query ? (
                <button
                  type="button"
                  aria-label="清空环境搜索"
                  onClick={() => setQuery('')}
                  className="absolute top-1/2 right-2 flex size-4 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-none hover:bg-surface-hover hover:text-foreground"
                >
                  <Icon name="X" className="size-3" />
                </button>
              ) : (
                onOpenCommandBar && (
                  <ActionTooltip label="命令栏与全局搜索" shortcut="⌘K" side="bottom">
                    <button
                      type="button"
                      data-slot="command-bar-trigger"
                      aria-label="命令栏 (⌘K)"
                      onClick={onOpenCommandBar}
                      className={cn(
                        controlRingFocusClass,
                        'absolute top-1/2 right-1.5 hidden -translate-y-1/2 items-center rounded-full px-1 py-0.5 text-muted-foreground transition-none hover:bg-surface-hover hover:text-foreground @[146px]:inline-flex',
                      )}
                    >
                      <Kbd>⌘K</Kbd>
                    </button>
                  </ActionTooltip>
                )
              )}
            </div>
            <ActionTooltip label="新建环境" side="bottom">
              <IconButton
                variant="default"
                size="icon-md"
                data-slot="sidebar-create-env"
                aria-label="新建环境"
                className="rounded-full"
                onClick={() => void hostEnvApi.openOverlay({ kind: 'create-env' })}
              >
                <Icon name="Plus" className="size-4" />
              </IconButton>
            </ActionTooltip>
          </div>
        )}
      </SidebarHeader>

      <SidebarContent
        ref={scrollContainerRef}
        data-slot="sidebar-virtual-viewport"
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        onKeyDown={handleViewportKeyDown}
        onFocusCapture={(event) => {
          const id = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-env-id]')?.dataset.envId ?? null;
          if (id) {
            focusedEnvIdRef.current = id;
            if (id !== focusedEnvId) setFocusedEnvId(id);
          }
        }}
        className={cn('relative z-[1] overflow-x-hidden overflow-y-auto', compact && 'px-1 py-2')}
      >
        {!ready && environments.length === 0 && (
          <div
            data-slot="sidebar-loading"
            aria-busy="true"
            className={cn('flex flex-col gap-1.5 py-2', compact ? 'items-center px-0' : 'px-2')}
          >
            <Skeleton className={cn(compact ? 'size-9 rounded-[var(--radius-lg)]' : 'h-8 w-full', 'opacity-60')} />
            <Skeleton className={cn(compact ? 'size-9 rounded-[var(--radius-lg)]' : 'h-8 w-5/6', 'opacity-45')} />
            <Skeleton className={cn(compact ? 'size-9 rounded-[var(--radius-lg)]' : 'h-8 w-2/3', 'opacity-30')} />
          </div>
        )}

        {ready &&
          environments.length === 0 &&
          !compact &&
          (loadError ? (
            <SidebarLoadError loadError={loadError} onRetryLoad={onRetryLoad} />
          ) : (
            <p className="px-3 py-6 text-center text-xs text-muted-foreground">还没有环境。点上方「+」新建开始。</p>
          ))}

        {environments.length > 0 && matchedCount === 0 && !compact && (
          <div className="flex flex-col items-center gap-2 px-3 py-6 text-center text-xs text-muted-foreground">
            <span>没有匹配「{query}」的环境。</span>
            <button
              type="button"
              onClick={() => setQuery('')}
              className={cn(
                controlRingFocusClass,
                'rounded-[var(--control-radius)] border border-border bg-control px-2.5 py-1 text-foreground hover:bg-control-hover',
              )}
            >
              清空搜索
            </button>
          </div>
        )}

        {logicalRows.length > 0 && (
          <div
            data-slot="sidebar-virtual-list"
            data-total-rows={logicalRows.length}
            className="relative w-full shrink-0"
            style={{ height: totalHeight }}
          >
            {visibleRange.indices.map((rowIndex) => {
              const row = logicalRows[rowIndex]!;
              if (row.kind === 'group-header') {
                const group = row.group;
                const toggle = () =>
                  group ? onToggleGroup(group.id, !row.collapsed) : setUngroupedCollapsed(!row.collapsed);
                const isDropTarget = dropTargetKey === row.bucketKey;
                return (
                  <div
                    key={row.key}
                    data-slot="sidebar-virtual-row"
                    data-row-kind="group"
                    data-group-key={row.bucketKey}
                    style={{ position: 'absolute', top: row.top, left: 0, right: 0, height: row.height }}
                    className={cn(
                      'flex items-center px-2',
                      isDropTarget && 'rounded-[var(--control-radius)] bg-surface-selected/70',
                    )}
                    onDragOver={(event) => handleBucketDragOver(event, row.bucketKey)}
                    onDragLeave={() => {
                      if (dropTargetKey === row.bucketKey) setDropTargetKey(null);
                    }}
                    onDrop={(event) => handleBucketDrop(event, group?.id)}
                    onContextMenu={
                      group
                        ? (event) =>
                            void openGroupContextMenu(event, group, row.allEnvs, {
                              onStart,
                              onStop,
                              onRenameGroup,
                              onRemoveGroup,
                              onToggleGroup,
                            })
                        : undefined
                    }
                  >
                    <SidebarGroupHeader
                      title={row.title}
                      count={row.count}
                      runningCount={row.runningCount}
                      collapsed={row.collapsed}
                      onToggle={toggle}
                    />
                  </div>
                );
              }

              if (row.kind === 'empty-group') {
                const isDropTarget = dropTargetKey === row.bucketKey;
                return (
                  <div
                    key={row.key}
                    data-slot="sidebar-virtual-row"
                    data-row-kind="empty"
                    style={{ position: 'absolute', top: row.top, left: 0, right: 0, height: row.height }}
                    className={cn(
                      'flex items-center px-4 text-xs text-muted-foreground',
                      isDropTarget && 'rounded-[var(--control-radius)] bg-surface-selected/70',
                    )}
                    onDragOver={(event) => handleBucketDragOver(event, row.bucketKey)}
                    onDrop={(event) => handleBucketDrop(event, row.groupId)}
                  >
                    空分组
                  </div>
                );
              }

              const env = row.env;
              return (
                <div
                  key={row.key}
                  role="none"
                  data-slot="sidebar-virtual-row"
                  data-row-kind="env"
                  draggable
                  onDragStart={(event) => handleRowDragStart(event, env.id)}
                  onDragEnd={handleRowDragEnd}
                  onDragOver={(event) => handleBucketDragOver(event, row.bucketKey)}
                  onDrop={(event) => handleBucketDrop(event, row.groupId)}
                  style={{ position: 'absolute', top: row.top, left: 0, right: 0, height: row.height }}
                  className={cn(compact ? 'flex items-center justify-center' : 'px-2')}
                >
                  <ul className="m-0 w-full list-none p-0">
                    <SidebarEnvRow
                      env={env}
                      selected={env.id === selected}
                      compact={compact}
                      pluginBadges={pluginBadges}
                      onSelect={onSelect}
                      onStart={onStart}
                      onStop={onStop}
                      onContextMenu={(event, target) =>
                        void openEnvironmentContextMenu(event, target, groups, pluginActions, {
                          onStart,
                          onStop,
                          onHibernate,
                          onTogglePin,
                          onClearCache,
                          onRemove,
                          onTakeover,
                          onRelease,
                          onMoveToGroup,
                          onRunPluginAction,
                        })
                      }
                    />
                  </ul>
                </div>
              );
            })}
          </div>
        )}
      </SidebarContent>

      <SidebarFooter
        className={cn('relative z-[1] border-t border-border', compact ? 'px-1.5 py-2' : 'gap-1.5 px-2 py-2')}
      >
        {compact ? (
          <div className="flex flex-col items-center gap-1">
            <ActionTooltip label="新建环境" side="right">
              <IconButton
                variant="ghost"
                data-slot="sidebar-create-env"
                aria-label="新建环境"
                className="size-8"
                onClick={() => void hostEnvApi.openOverlay({ kind: 'create-env' })}
              >
                <Icon name="Plus" />
              </IconButton>
            </ActionTooltip>
            <ActionTooltip
              label={memorySnap ? `${memoryStatusText} · ${formatMemoryKb(memorySnap.totalMemoryKb)}` : '查看内存占用'}
              side="right"
            >
              <button
                type="button"
                data-slot="sidebar-memory-capsule"
                aria-label="查看内存占用与一键休眠"
                onClick={openMemoryQuickPopover}
                className={cn(
                  listItemInteractiveClass,
                  'relative inline-flex size-8 items-center justify-center text-muted-foreground hover:text-foreground',
                )}
              >
                <Icon name="Activity" className="size-4" />
                <StatusDot tone={memoryTone} className="absolute top-1.5 right-1.5 ring-1 ring-sidebar" />
              </button>
            </ActionTooltip>

            {(railPages.length > 0 || onOpenSettings) && (
              <>
                <span className="my-0.5 h-px w-5 bg-border" aria-hidden />
                <nav data-slot="sidebar-dock" aria-label="全局导航" className="flex flex-col items-center gap-1">
                  {railPages.map((page) => {
                    const active =
                      activeRoute === 'pluginPage' &&
                      activePluginPage?.pluginId === page.pluginId &&
                      activePluginPage?.id === page.id;
                    return (
                      <ActionTooltip key={`${page.pluginId}:${page.id}`} label={page.title} side="right">
                        <button
                          type="button"
                          data-slot="dock-plugin-page"
                          data-plugin-id={page.pluginId}
                          data-surface-id={page.id}
                          aria-label={page.title}
                          aria-current={active ? 'page' : undefined}
                          onClick={() => onOpenPluginPage?.(page.pluginId, page.id)}
                          className={compactDockItemClass(active)}
                        >
                          <PluginBrandGlyph
                            pluginId={page.pluginId}
                            icon={page.icon}
                            size={16}
                            className={cn(!active && 'opacity-80')}
                          />
                        </button>
                      </ActionTooltip>
                    );
                  })}

                  {onOpenSettings && (
                    <ActionTooltip label="设置" side="right">
                      <button
                        type="button"
                        data-slot="settings-trigger"
                        aria-label="设置"
                        aria-current={settingsActive ? 'page' : undefined}
                        onClick={() => onOpenSettings()}
                        className={compactDockItemClass(settingsActive)}
                      >
                        <Icon name="Settings" className="size-4" />
                      </button>
                    </ActionTooltip>
                  )}
                </nav>
              </>
            )}

            {onToggleCompact ? (
              <ActionTooltip label="展开侧栏" shortcut="⌘B" side="right">
                <IconButton
                  variant="ghost"
                  data-slot="sidebar-toggle"
                  aria-label="展开侧栏"
                  aria-expanded={false}
                  className="size-8"
                  onClick={onToggleCompact}
                >
                  <Icon name="PanelLeftOpen" />
                </IconButton>
              </ActionTooltip>
            ) : null}
          </div>
        ) : (
          <>
            <div className="flex items-center px-1 text-[length:var(--font-size-micro)] leading-4 text-subtle-foreground tabular-nums">
              <span>
                {!ready && environments.length === 0
                  ? '正在加载环境…'
                  : `${runningCount} 运行 / ${environments.length} 环境`}
              </span>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                data-slot="sidebar-memory-capsule"
                title="查看内存占用与一键休眠"
                aria-label="查看内存占用与一键休眠"
                onClick={openMemoryQuickPopover}
                className={cn(
                  listItemInteractiveClass,
                  'inline-flex h-[var(--control-height-icon)] min-w-0 flex-1 items-center gap-1.5 border border-border bg-control/80 px-2 text-[length:var(--font-size-micro)] text-muted-foreground hover:bg-control-hover hover:text-foreground',
                )}
              >
                <StatusDot tone={memoryTone} />
                <span className="min-w-0 truncate">{memoryStatusText}</span>
                {memorySnap && (
                  <span className="ml-auto shrink-0 font-mono tabular-nums text-subtle-foreground">
                    {formatMemoryKb(memorySnap.totalMemoryKb)}
                  </span>
                )}
              </button>
              <ActionTooltip label="新建分组" side="top">
                <IconButton variant="ghost" aria-label="新建分组" onClick={() => void createGroup()}>
                  <Icon name="FolderPlus" />
                </IconButton>
              </ActionTooltip>
            </div>

            {(railPages.length > 0 || onOpenSettings) && (
              <nav
                data-slot="sidebar-dock"
                aria-label="全局导航"
                className={cn('flex items-center gap-1 pt-0.5', dockWrap && 'flex-wrap')}
              >
                {railPages.map((page) => {
                  const active =
                    activeRoute === 'pluginPage' &&
                    activePluginPage?.pluginId === page.pluginId &&
                    activePluginPage?.id === page.id;
                  return (
                    <button
                      key={`${page.pluginId}:${page.id}`}
                      type="button"
                      data-slot="dock-plugin-page"
                      data-plugin-id={page.pluginId}
                      data-surface-id={page.id}
                      aria-label={page.title}
                      aria-current={active ? 'page' : undefined}
                      title={page.title}
                      onClick={() => onOpenPluginPage?.(page.pluginId, page.id)}
                      className={dockItemClass(active, dockWrap)}
                    >
                      <PluginBrandGlyph
                        pluginId={page.pluginId}
                        icon={page.icon}
                        size={14}
                        className={cn(!active && 'opacity-80')}
                      />
                      <span className="truncate">{page.title}</span>
                    </button>
                  );
                })}
                {onOpenSettings && (
                  <button
                    type="button"
                    data-slot="settings-trigger"
                    aria-label="设置"
                    aria-current={settingsActive ? 'page' : undefined}
                    onClick={() => onOpenSettings()}
                    className={dockItemClass(settingsActive, dockWrap)}
                  >
                    <Icon name="Settings" className="size-3.5 shrink-0" />
                    <span className="truncate">设置</span>
                  </button>
                )}
              </nav>
            )}
          </>
        )}
      </SidebarFooter>
    </Sidebar>
  );
}
