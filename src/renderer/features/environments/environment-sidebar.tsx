import { toast } from 'sonner';
import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import { ActionTooltip } from '@/components/action-tooltip';
import { Icon } from '@/components/icons';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { IconButton } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInput,
} from '@/components/ui/sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import { StatusDot, type StatusDotTone } from '@/components/ui/status-dot';
import { disclosureInnerClassName, disclosureShellClassName } from '@/lib/disclosure-motion';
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
import { openEnvironmentContextMenu, openGroupContextMenu } from './sidebar-menus';

const DRAG_CLASS = 'select-none [app-region:drag] [-webkit-app-region:drag]';
const NO_DRAG_CLASS = '[app-region:no-drag] [-webkit-app-region:no-drag]';

async function createGroup(): Promise<void> {
  const values = await window.envApi.openOverlay<OverlayFormValues>({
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
    await window.envApi.groupCreate(name);
  } catch (error) {
    toast.error('新建分组失败', { description: formatUiError(error) });
  }
}

interface Props {
  environments: Environment[];
  groups: Group[];
  selected?: string;
  pinnedEnvIds?: readonly string[];
  /** 首屏数据是否已从主进程拉回；false 时展示轻量占位而非误报「还没有环境」。 */
  ready?: boolean;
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
}

const UNGROUPED = '__ungrouped__';
const UNGROUPED_COLLAPSED_KEY = 'warren.sidebar.ungroupedCollapsed';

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
}

function buildBuckets(environments: Environment[], groups: Group[]): Bucket[] {
  const sorted = [...environments].sort((a, b) => a.order - b.order);
  const buckets: Bucket[] = groups.map((group) => ({
    key: group.id,
    group,
    environments: sorted.filter((env) => env.groupId === group.id),
  }));
  const orphans = sorted.filter((env) => !env.groupId || !groups.some((g) => g.id === env.groupId));
  if (orphans.length > 0 || groups.length > 0) {
    buckets.push({ key: UNGROUPED, environments: orphans });
  }
  return buckets;
}

function dockItemClass(active: boolean, wrap = false): string {
  return cn(
    controlRingFocusClass,
    'inline-flex h-[var(--control-height-icon)] items-center justify-center gap-1 rounded-[var(--control-radius)] border px-1.5 text-xs transition-none select-none',
    wrap ? 'min-w-[68px] flex-grow' : 'min-w-0 flex-1',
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
  pinnedEnvIds,
  ready = true,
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
}: Props) {
  const [query, setQuery] = useState('');
  const [memorySnap, setMemorySnap] = useState<MemorySnapshot | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [ungroupedCollapsed, setUngroupedCollapsed] = useState<boolean>(readUngroupedCollapsed);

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
    if (typeof window === 'undefined' || !window.envApi?.memorySnapshot) return;
    let active = true;
    const pull = () => {
      if (document.hidden) return;
      void window.envApi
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
    void window.envApi.openPopover({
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

  const selectedEnv = selected ? environments.find((env) => env.id === selected) : undefined;
  const cornerGlowStyle = selectedEnv
    ? ({ '--env-rail-glow-hue': String(getEnvIdentity(selectedEnv.id, selectedEnv.name).hue) } as CSSProperties)
    : undefined;

  const hasQuery = query.trim().length > 0;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return environments;
    return environments.filter((env) =>
      [
        env.id,
        env.name,
        env.proxy ? redactProxyUrl(env.proxy) : '',
        env.title,
        env.currentUrl ? redactUrl(env.currentUrl) : '',
      ]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(q)),
    );
  }, [environments, query]);

  const buckets = useMemo(() => buildBuckets(filtered, groups), [filtered, groups]);
  const visibleBuckets = useMemo(
    () => (hasQuery ? buckets.filter((bucket) => bucket.environments.length > 0) : buckets),
    [buckets, hasQuery],
  );
  const runningCount = environments.filter((env) => env.status === 'running').length;
  const fleetActive = activeRoute === 'fleet';
  const settingsActive = activeRoute === 'settings';
  const dockWrap = railPages.length > 2;

  return (
    <Sidebar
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
            <div className="relative min-w-0 flex-1">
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
                  query ? 'pr-7' : 'pr-12',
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
                        'absolute top-1/2 right-1.5 inline-flex -translate-y-1/2 items-center rounded-full px-1 py-0.5 text-muted-foreground transition-none hover:bg-surface-hover hover:text-foreground',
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
                onClick={() => void window.envApi.openOverlay({ kind: 'create-env' })}
              >
                <Icon name="Plus" className="size-4" />
              </IconButton>
            </ActionTooltip>
          </div>
        )}
      </SidebarHeader>

      <SidebarContent className={cn('relative z-[1]', compact && 'px-1 py-2')}>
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

        {ready && environments.length === 0 && !compact && (
          <p className="px-3 py-6 text-center text-xs text-muted-foreground">还没有环境。点上方「+」新建开始。</p>
        )}

        {environments.length > 0 && filtered.length === 0 && !compact && (
          <p className="px-3 py-6 text-center text-xs text-muted-foreground">没有匹配「{query}」的环境。</p>
        )}

        {visibleBuckets.map((bucket) => {
          const group = bucket.group;
          const isCollapsedSetting = group ? group.collapsed : ungroupedCollapsed;
          const forceExpandForSearch = hasQuery && bucket.environments.length > 0;
          const collapsed = !compact && isCollapsedSetting && !forceExpandForSearch;
          const toggle = () => (group ? onToggleGroup(group.id, !collapsed) : setUngroupedCollapsed(!collapsed));
          const running = bucket.environments.filter((env) => env.status === 'running').length;

          return (
            <SidebarGroup
              key={bucket.key}
              className={cn(compact ? 'px-0 py-0.5' : 'py-0.5')}
              onContextMenu={
                group
                  ? (event) =>
                      void openGroupContextMenu(
                        event,
                        group,
                        environments.filter((env) => env.groupId === group.id),
                        { onStart, onStop, onRenameGroup, onRemoveGroup, onToggleGroup },
                      )
                  : undefined
              }
            >
              {!compact && (
                <SidebarGroupHeader
                  title={group?.name ?? '未分组'}
                  count={bucket.environments.length}
                  runningCount={running}
                  collapsed={collapsed}
                  onToggle={toggle}
                />
              )}

              <div className={disclosureShellClassName(!collapsed)}>
                <SidebarGroupContent className={disclosureInnerClassName()} inert={collapsed}>
                  <ul className={cn('flex flex-col', compact ? 'items-center gap-1' : 'mt-0.5 gap-0.5')}>
                    {bucket.environments.map((env) => (
                      <SidebarEnvRow
                        key={env.id}
                        env={env}
                        selected={env.id === selected}
                        compact={compact}
                        pluginBadges={pluginBadges}
                        onSelect={onSelect}
                        onStart={onStart}
                        onStop={onStop}
                        onContextMenu={(event, target) =>
                          void openEnvironmentContextMenu(event, target, groups, pluginActions, {
                            pinnedEnvIds,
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
                    ))}
                    {!compact && bucket.environments.length === 0 && (
                      <li className="px-2 py-1.5 text-xs text-muted-foreground">空分组</li>
                    )}
                  </ul>
                </SidebarGroupContent>
              </div>
            </SidebarGroup>
          );
        })}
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
                onClick={() => void window.envApi.openOverlay({ kind: 'create-env' })}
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
