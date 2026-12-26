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
import { Button, IconButton } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Sidebar, SidebarContent } from '@/components/ui/sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import { getEnvIdentity } from '@/lib/env-identity';
import { hostEnvApi } from '@/lib/host-bridge';
import type { PluginBadgeSnapshot } from '@/lib/plugin-badges';
import type { PluginEnvAction, PluginRailPage } from '@/lib/plugin-sdk-types';
import { cn, isImeEvent } from '@/lib/utils';
import type { SettingsSection, StageRoute } from '@/state/navigation-store';
import type { Environment, Group, MemorySnapshot } from '@shared/types';
import { SidebarDockFooter, SidebarSearchHeader } from './sidebar-dock';
import { SidebarEnvRow } from './sidebar-env-row';
import { SidebarGroupHeader } from './sidebar-group-header';
import { SidebarLoadError } from './sidebar-load-error';
import { openEnvironmentContextMenu, openGroupContextMenu } from './sidebar-menus';
import {
  buildBucketsSinglePass,
  buildSidebarLogicalRows,
  computeVisibleRowIndices,
  DEFAULT_SIDEBAR_VIEWPORT_HEIGHT,
  DRAG_ENV_MIME,
  matchesSidebarQuery,
  persistSidebarGroupMode,
  persistSidebarSortMode,
  persistStatusCollapsedMap,
  persistUngroupedCollapsed,
  readSidebarGroupMode,
  readSidebarSortMode,
  readStatusCollapsedMap,
  readUngroupedCollapsed,
  type SidebarGroupMode,
  type SidebarSortMode,
} from './sidebar-model';

const DRAG_CLASS = 'select-none [app-region:drag] [-webkit-app-region:drag]';
const NO_DRAG_CLASS = '[app-region:no-drag] [-webkit-app-region:no-drag]';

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

function queryRowFocusable(container: HTMLElement | null, envId: string): HTMLElement | null {
  const escaped = CSS.escape(envId);
  return (
    container?.querySelector<HTMLElement>(
      `[data-env-id="${escaped}"] [data-slot="list-row-main"], [data-env-id="${escaped}"] [data-slot="sidebar-compact-env"], [data-env-id="${escaped}"] button`,
    ) ?? null
  );
}

const GROUP_MODE_LABELS: Record<SidebarGroupMode, string> = {
  group: '按分组',
  status: '按状态',
  flat: '不分组',
};

const SORT_MODE_LABELS: Record<SidebarSortMode, string> = {
  manual: '默认顺序',
  status: '运行优先',
  recent: '最近活跃',
  name: '名称 A–Z',
};

function SidebarOrganizeMenu({
  groupMode,
  sortMode,
  onGroupModeChange,
  onSortModeChange,
}: {
  groupMode: SidebarGroupMode;
  sortMode: SidebarSortMode;
  onGroupModeChange: (next: SidebarGroupMode) => void;
  onSortModeChange: (next: SidebarSortMode) => void;
}) {
  const isCustom = groupMode !== 'group' || sortMode !== 'manual';
  return (
    <DropdownMenu>
      <ActionTooltip
        label={`组织与排序 · ${GROUP_MODE_LABELS[groupMode]} / ${SORT_MODE_LABELS[sortMode]}`}
        side="bottom"
      >
        <DropdownMenuTrigger
          render={
            <IconButton
              variant={isCustom ? 'secondary' : 'ghost'}
              data-slot="sidebar-organize-trigger"
              aria-label="组织与排序"
              className={cn(isCustom && 'border-surface-selected-border bg-surface-selected text-foreground')}
            />
          }
        >
          <Icon name="Sliders" />
        </DropdownMenuTrigger>
      </ActionTooltip>
      <DropdownMenuContent align="end" className="w-44 min-w-44">
        <DropdownMenuGroup>
          <DropdownMenuLabel>组织方式</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={groupMode}
            onValueChange={(value) => {
              if (value === 'group' || value === 'status' || value === 'flat') onGroupModeChange(value);
            }}
          >
            <DropdownMenuRadioItem value="group" data-slot="sidebar-group-mode-group">
              按分组
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="status" data-slot="sidebar-group-mode-status">
              按状态
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="flat" data-slot="sidebar-group-mode-flat">
              不分组（平铺）
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>排序方式</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={sortMode}
            onValueChange={(value) => {
              if (value === 'manual' || value === 'status' || value === 'recent' || value === 'name') {
                onSortModeChange(value);
              }
            }}
          >
            <DropdownMenuRadioItem value="manual" data-slot="sidebar-sort-mode-manual">
              默认顺序
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="status" data-slot="sidebar-sort-mode-status">
              运行中优先
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="recent" data-slot="sidebar-sort-mode-recent">
              最近活跃
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="name" data-slot="sidebar-sort-mode-name">
              名称 A–Z
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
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
  const [groupMode, setGroupMode] = useState<SidebarGroupMode>(readSidebarGroupMode);
  const [sortMode, setSortMode] = useState<SidebarSortMode>(readSidebarSortMode);
  const [statusCollapsedMap, setStatusCollapsedMap] = useState<Record<string, boolean>>(readStatusCollapsedMap);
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
    persistUngroupedCollapsed(ungroupedCollapsed);
  }, [ungroupedCollapsed]);

  useEffect(() => {
    persistSidebarGroupMode(groupMode);
  }, [groupMode]);

  useEffect(() => {
    persistSidebarSortMode(sortMode);
  }, [sortMode]);

  useEffect(() => {
    persistStatusCollapsedMap(statusCollapsedMap);
  }, [statusCollapsedMap]);

  useEffect(() => {
    if (!searchFocusToken || compact) return;
    const frame = window.requestAnimationFrame(() => searchInputRef.current?.focus());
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

  const openMemoryQuickPopover = useCallback((event: MouseEvent<HTMLButtonElement>) => {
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
  }, []);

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
  } = useMemo(
    () => buildBucketsSinglePass(environments, groups, query, groupMode, sortMode),
    [environments, groups, query, groupMode, sortMode],
  );

  const { logicalRows, envIndexById, visibleEnvIds, totalHeight } = useMemo(
    () => buildSidebarLogicalRows(visibleBuckets, ungroupedCollapsed, hasQuery, compact, statusCollapsedMap),
    [visibleBuckets, ungroupedCollapsed, hasQuery, compact, statusCollapsedMap],
  );

  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_SIDEBAR_VIEWPORT_HEIGHT;
  const clampedScrollTop = Math.min(scrollTop, Math.max(0, totalHeight - effectiveViewportHeight));
  const visibleRange = useMemo(
    () =>
      computeVisibleRowIndices(
        logicalRows,
        clampedScrollTop,
        effectiveViewportHeight,
        dragEnvId ?? focusedEnvId,
        envIndexById,
      ),
    [logicalRows, clampedScrollTop, effectiveViewportHeight, dragEnvId, focusedEnvId, envIndexById],
  );

  const scrollToEnv = useCallback(
    (envId: string, focusAfter = false) => {
      const rowIdx = envIndexById.get(envId);
      if (rowIdx === undefined) {
        const env = environments.find((item) => item.id === envId);
        if (!env) return;
        const lowerQuery = query.trim().toLowerCase();
        if (lowerQuery && !matchesSidebarQuery(env, lowerQuery)) {
          pendingScrollTargetRef.current = null;
          return;
        }
        // 保留待滚动目标：分组展开并重建 logicalRows 后由 effect 完成滚入视口与聚焦
        pendingScrollTargetRef.current = { envId, focusAfter };
        if (groupMode === 'status') {
          setStatusCollapsedMap((prev) => {
            if (Object.values(prev).every((v) => !v)) return prev;
            return {};
          });
          return;
        }
        const knownGroup = env.groupId ? groups.find((group) => group.id === env.groupId) : undefined;
        if (knownGroup) {
          if (knownGroup.collapsed) onToggleGroup(knownGroup.id, false);
        } else if (ungroupedCollapsed) {
          setUngroupedCollapsed(false);
        }
        return;
      }
      pendingScrollTargetRef.current = null;
      const row = logicalRows[rowIdx]!;
      let nextTop = clampedScrollTop;
      if (row.top < clampedScrollTop) nextTop = row.top;
      else if (row.top + row.height > clampedScrollTop + effectiveViewportHeight) {
        nextTop = Math.max(0, row.top + row.height - effectiveViewportHeight);
      }
      if (scrollContainerRef.current && scrollContainerRef.current.scrollTop !== nextTop) {
        scrollContainerRef.current.scrollTop = nextTop;
      }
      if (nextTop !== scrollTop) setScrollTop(nextTop);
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
      groupMode,
      onToggleGroup,
    ],
  );

  useImperativeHandle(controlRef, () => ({ scrollToEnv: (id: string) => scrollToEnv(id, true) }), [scrollToEnv]);

  useEffect(() => {
    const pending = pendingScrollTargetRef.current;
    if (!pending) return;
    if (!envIndexById.has(pending.envId)) {
      if (!environments.some((item) => item.id === pending.envId)) pendingScrollTargetRef.current = null;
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
    const btn = queryRowFocusable(scrollContainerRef.current, targetId);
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
      const nextEl = queryRowFocusable(scrollContainerRef.current, nextId);
      if (nextEl) {
        focusedEnvIdRef.current = nextId;
        nextEl.focus({ preventScroll: true });
        return;
      }
      const nextRowIdx = envIndexById.get(nextId);
      if (nextRowIdx !== undefined && scrollContainerRef.current) {
        focusedEnvIdRef.current = nextId;
        pendingFocusEnvIdRef.current = nextId;
        scrollContainerRef.current.scrollTop = Math.max(0, logicalRows[nextRowIdx]!.top);
        window.requestAnimationFrame(() => {
          const targetBtn = queryRowFocusable(scrollContainerRef.current, nextId);
          if (targetBtn) {
            pendingFocusEnvIdRef.current = null;
            targetBtn.focus({ preventScroll: true });
          }
        });
        return;
      }
    }
    focusedEnvIdRef.current = null;
    if (searchInputRef.current?.isConnected) {
      searchInputRef.current.focus();
      return;
    }
    sidebarRootRef.current
      ?.querySelector<HTMLElement>('[data-slot="sidebar-create-env"], [data-slot="sidebar-compact-search"]')
      ?.focus();
  }, [visibleEnvIds, envIndexById, logicalRows, compact]);

  const handleViewportKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isImeEvent(event) || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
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
    if (envId) onMoveToGroup(envId, groupId);
  };

  const fleetActive = activeRoute === 'fleet';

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
          compact ? 'justify-center px-1' : 'justify-end gap-0.5 pr-1 pl-3',
          DRAG_CLASS,
        )}
      >
        {!compact && (
          <div className={cn('flex items-center gap-0.5', NO_DRAG_CLASS)}>
            <SidebarOrganizeMenu
              groupMode={groupMode}
              sortMode={sortMode}
              onGroupModeChange={setGroupMode}
              onSortModeChange={setSortMode}
            />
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

      <SidebarSearchHeader
        compact={compact}
        fleetActive={fleetActive}
        query={query}
        searchInputRef={searchInputRef}
        onQueryChange={setQuery}
        onToggleFleetWall={onToggleFleetWall}
        onExpandFromCompact={onExpandFromCompact}
        onToggleCompact={onToggleCompact}
      />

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
            <Button size="xs" variant="outline" onClick={() => setQuery('')}>
              清空搜索
            </Button>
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
                const isStatusBucket = row.bucketKey.startsWith('status:');
                const toggle = () => {
                  if (group) {
                    onToggleGroup(group.id, !row.collapsed);
                    return;
                  }
                  if (isStatusBucket) {
                    setStatusCollapsedMap((prev) => ({ ...prev, [row.bucketKey]: !row.collapsed }));
                    return;
                  }
                  setUngroupedCollapsed(!row.collapsed);
                };
                const isDropTarget = groupMode === 'group' && dropTargetKey === row.bucketKey;
                return (
                  <div
                    key={row.key}
                    data-slot="sidebar-virtual-row"
                    data-row-kind="group"
                    data-group-key={row.bucketKey}
                    style={{ position: 'absolute', top: row.top, left: 0, right: 0, height: row.height }}
                    className={cn(
                      'flex items-center pr-1 pl-3',
                      isDropTarget && 'rounded-[var(--control-radius)] bg-surface-selected/70',
                    )}
                    onDragOver={
                      groupMode === 'group' ? (event) => handleBucketDragOver(event, row.bucketKey) : undefined
                    }
                    onDragLeave={
                      groupMode === 'group'
                        ? () => {
                            if (dropTargetKey === row.bucketKey) setDropTargetKey(null);
                          }
                        : undefined
                    }
                    onDrop={groupMode === 'group' ? (event) => handleBucketDrop(event, group?.id) : undefined}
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
                  draggable={groupMode === 'group'}
                  onDragStart={groupMode === 'group' ? (event) => handleRowDragStart(event, env.id) : undefined}
                  onDragEnd={
                    groupMode === 'group'
                      ? () => {
                          setDragEnvId(null);
                          setDropTargetKey(null);
                        }
                      : undefined
                  }
                  onDragOver={groupMode === 'group' ? (event) => handleBucketDragOver(event, row.bucketKey) : undefined}
                  onDrop={groupMode === 'group' ? (event) => handleBucketDrop(event, row.groupId) : undefined}
                  style={{ position: 'absolute', top: row.top, left: 0, right: 0, height: row.height }}
                  className={cn(compact ? 'flex items-center justify-center' : 'pr-1 pl-3')}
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

      <SidebarDockFooter
        compact={compact}
        ready={ready}
        environmentCount={environments.length}
        runningCount={runningCount}
        memorySnap={memorySnap}
        activeRoute={activeRoute}
        railPages={railPages}
        activePluginPage={activePluginPage}
        onOpenMemoryQuick={openMemoryQuickPopover}
        onOpenPluginPage={onOpenPluginPage}
        onOpenSettings={onOpenSettings}
      />
    </Sidebar>
  );
}
