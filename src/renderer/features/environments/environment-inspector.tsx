import { useCallback, useEffect, useMemo, useRef, useState, type WheelEvent as ReactWheelEvent } from 'react';
import { PluginSurfaceHost } from '@/app/plugin-surfaces';
import { ActionTooltip } from '@/components/action-tooltip';
import { Icon } from '@/components/icons';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { Badge } from '@/components/ui/badge';
import { IconButton } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import type { PluginInspectorTab } from '@/lib/plugin-sdk-types';
import type {
  ConsoleEntry,
  CookieSummary,
  Environment,
  EventRecord,
  NetHit,
  NetRule,
  SnapshotResult,
  SpaceId,
} from '@shared/types';
import {
  ConsoleInspectorPanel,
  EventsInspectorPanel,
  NetRulesPanel,
  NetworkInspectorPanel,
  SnapshotInspectorPanel,
  StorageInspectorPanel,
  type NetworkEntryDetail,
} from './inspector-panels';

interface Props {
  current?: Environment;
  events: EventRecord[];
  snapshot?: SnapshotResult;
  snapshotLoading: boolean;
  consoleEntries: ConsoleEntry[];
  networkEntries: NetworkEntryDetail[];
  netRules: NetRule[];
  netHits: NetHit[];
  /** 存储页：cookie 元数据（没有值）；undefined = 还没读过 */
  cookies?: CookieSummary[];
  onNetRuleToggle: (ruleId: string, enabled: boolean) => void;
  activeTab: string;
  onTabChange: (tab: string) => void;
  onRefreshSnapshot: () => void;
  onRefreshCookies?: () => void;
  pluginTabs?: PluginInspectorTab[];
  environmentId?: string;
  space?: SpaceId;
  url?: string;
  onOpenPluginPage?: (pluginId: string, surfaceId: string) => void;
  dock?: 'bottom' | 'right';
  onToggleDock?: () => void;
  maximized?: boolean;
  onToggleMaximize?: () => void;
  onClose?: () => void;
}

function getPluginTabValue(tab: PluginInspectorTab): string {
  return `plugin:${tab.pluginId}:${tab.id}`;
}

/**
 * 结构化检查器（支持默认底部宽屏与右侧抽屉两种停靠形态）：
 * - CSS mask-image 左右边缘滚动渐隐（无翻页箭头噪音），右侧窄抽屉支持滚轮横滚与溢出快切菜单；
 * - 6 个内置结构化标签 + 分隔符后动态挂载的随页插件伴随页（按 `plugin:${pluginId}:${id}` 命名空间防碰撞）；
 * - 支持一键切换底部/右侧停靠、全舞台最大化 / 还原 + 关闭按钮。
 */
export function EnvironmentInspector({
  current,
  events,
  snapshot,
  snapshotLoading,
  consoleEntries,
  networkEntries,
  netRules,
  netHits,
  cookies,
  onNetRuleToggle,
  activeTab,
  onTabChange,
  onRefreshSnapshot,
  onRefreshCookies,
  pluginTabs = [],
  environmentId,
  space = 'person',
  url = '',
  onOpenPluginPage,
  dock = 'bottom',
  onToggleDock,
  maximized = false,
  onToggleMaximize,
  onClose,
}: Props) {
  const running = current?.status === 'running';
  const wide = dock === 'bottom' || maximized;
  const errorCount = consoleEntries.filter((entry) => entry.level === 'error').length;
  const networkErrorCount = networkEntries.filter((entry) => entry.status === 0 || entry.status >= 400).length;
  const tabsListRef = useRef<HTMLDivElement>(null);
  const [tabsOverflowing, setTabsOverflowing] = useState(false);
  const [eventActorFilter, setEventActorFilter] = useState<'all' | 'agent' | 'human' | 'system'>('all');
  const [onlyCurrentEnv, setOnlyCurrentEnv] = useState(false);
  const [eventQuery, setEventQuery] = useState('');
  const [expandedEventId, setExpandedEventId] = useState<string | null>(null);

  const syncTabFade = useCallback(() => {
    const list = tabsListRef.current;
    if (!list) return;
    const start = list.scrollLeft > 4;
    const end = list.scrollLeft + list.clientWidth < list.scrollWidth - 4;
    const overflowing = list.scrollWidth > list.clientWidth + 2;
    list.dataset.fadeStart = start ? 'true' : 'false';
    list.dataset.fadeEnd = end ? 'true' : 'false';
    setTabsOverflowing((prev) => (prev === overflowing ? prev : overflowing));
  }, []);

  const handleTabsWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      const list = tabsListRef.current;
      if (!list) return;
      const hasLayout = list.scrollWidth > 0 || list.clientWidth > 0;
      const canScrollX = list.scrollWidth > list.clientWidth;
      if (hasLayout && !canScrollX) return;
      if (!hasLayout && dock !== 'right') return;
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (delta === 0) return;
      const prev = list.scrollLeft;
      const next = canScrollX
        ? Math.max(0, Math.min(list.scrollWidth - list.clientWidth, prev + delta))
        : Math.max(0, prev + delta);
      if (next !== prev) {
        event.preventDefault();
        list.scrollLeft = next;
        syncTabFade();
      }
    },
    [dock, syncTabFade],
  );

  useEffect(() => {
    const list = tabsListRef.current;
    if (!list) return;
    const active = list.querySelector<HTMLElement>(
      '[data-slot="tabs-trigger"][data-active], [data-slot="tabs-trigger"][aria-selected="true"]',
    );
    active?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    syncTabFade();
  }, [activeTab, pluginTabs.length, syncTabFade]);

  useEffect(() => {
    const list = tabsListRef.current;
    if (!list) return;
    syncTabFade();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncTabFade) : null;
    observer?.observe(list);
    return () => observer?.disconnect();
  }, [syncTabFade, pluginTabs.length]);

  const filteredEvents = useMemo(() => {
    const q = eventQuery.trim().toLowerCase();
    return events
      .slice(-120)
      .reverse()
      .filter((event) => {
        if (onlyCurrentEnv && current && event.environmentId !== current.id) return false;
        if (eventActorFilter !== 'all' && event.actor !== eventActorFilter) return false;
        if (!q) return true;
        return event.message.toLowerCase().includes(q) || event.actor.toLowerCase().includes(q);
      });
  }, [events, eventActorFilter, eventQuery, onlyCurrentEnv, current]);

  const builtinTabItems = [
    { id: 'events', label: 'Agent 轨迹', disabled: false, badge: null as React.ReactNode },
    { id: 'snapshot', label: '快照', disabled: !running, badge: null },
    {
      id: 'console',
      label: '控制台',
      disabled: !running,
      badge:
        errorCount > 0 ? (
          <Badge
            variant="destructive"
            data-slot="inspector-console-errors"
            className="h-4 min-w-4 gap-1 px-1.5 text-[10px] tabular-nums"
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-danger" />
            {errorCount}
          </Badge>
        ) : null,
    },
    {
      id: 'network',
      label: '网络请求',
      disabled: !running,
      badge:
        networkErrorCount > 0 ? (
          <Badge
            variant="destructive"
            data-slot="inspector-network-errors"
            title={`共 ${networkEntries.length} 条请求，其中 ${networkErrorCount} 条异常`}
            className="h-4 min-w-4 px-1.5 text-[10px] tabular-nums"
          >
            {networkErrorCount}
          </Badge>
        ) : networkEntries.length > 0 ? (
          <Badge variant="secondary" className="h-4 min-w-4 px-1.5 text-[10px] tabular-nums">
            {networkEntries.length}
          </Badge>
        ) : null,
    },
    {
      id: 'rules',
      label: '拦截规则',
      disabled: !running,
      badge:
        netRules.length > 0 ? (
          <Badge variant="secondary" className="h-4 min-w-4 px-1.5 text-[10px] tabular-nums">
            {netRules.length}
          </Badge>
        ) : null,
    },
    {
      id: 'storage',
      label: '存储',
      disabled: !running,
      badge:
        cookies && cookies.length > 0 ? (
          <Badge variant="secondary" className="h-4 min-w-4 px-1.5 text-[10px] tabular-nums">
            {cookies.length}
          </Badge>
        ) : null,
    },
  ];

  return (
    <Tabs
      value={activeTab}
      onValueChange={onTabChange}
      data-slot="environment-inspector"
      data-dock={dock}
      data-maximized={maximized ? 'true' : 'false'}
      className="h-full w-full min-w-0 gap-0 overflow-hidden bg-canvas"
    >
      <div
        className={cn(
          'flex shrink-0 items-center gap-1 border-b border-border px-1.5',
          dock === 'bottom' && !maximized ? 'h-[38px]' : 'h-[var(--shell-address-row-height)]',
        )}
      >
        <div className="relative min-w-0 flex-1 overflow-hidden">
          <TabsList
            ref={tabsListRef}
            variant="pill"
            onScroll={syncTabFade}
            onWheel={handleTabsWheel}
            className="warren-fade-x scroll-fade-x h-[var(--control-height-icon)] w-full min-w-0 justify-start gap-1 overflow-x-auto px-0.5"
          >
            {builtinTabItems.map((item, idx) => {
              const isSelected = activeTab === item.id;
              const nextIsSelected = builtinTabItems[idx + 1]?.id === activeTab;
              const hasNextBuiltin = idx < builtinTabItems.length - 1;
              return (
                <TabsTrigger
                  key={item.id}
                  value={item.id}
                  disabled={item.disabled}
                  className={cn(
                    'relative h-[var(--control-height-icon)] shrink-0 flex-none px-2 text-[12px] font-medium',
                    hasNextBuiltin &&
                      !isSelected &&
                      !nextIsSelected &&
                      'after:pointer-events-none after:absolute after:top-1/2 after:-right-[3px] after:h-4 after:w-px after:-translate-y-1/2 after:bg-border-strong hover:after:opacity-0',
                  )}
                >
                  {item.label}
                  {item.badge}
                </TabsTrigger>
              );
            })}
            {pluginTabs.length > 0 && (
              <span
                data-slot="inspector-plugin-group"
                className="inline-flex shrink-0 items-center gap-1 pl-1 pr-0.5 select-none"
              >
                <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border-strong" />
                <span className="px-0.5 text-[11px] font-medium text-subtle-foreground">随页</span>
              </span>
            )}
            {pluginTabs.map((tab, pIdx) => {
              const value = getPluginTabValue(tab);
              const isSelected = activeTab === value;
              const nextTab = pluginTabs[pIdx + 1];
              const nextIsSelected = nextTab ? activeTab === getPluginTabValue(nextTab) : false;
              return (
                <TabsTrigger
                  key={value}
                  value={value}
                  disabled={!running}
                  data-kubai-trigger=""
                  className={cn(
                    'relative h-[var(--control-height-icon)] shrink-0 flex-none gap-1 px-2 text-[12px] font-medium',
                    pIdx < pluginTabs.length - 1 &&
                      !isSelected &&
                      !nextIsSelected &&
                      'after:pointer-events-none after:absolute after:top-1/2 after:-right-[3px] after:h-4 after:w-px after:-translate-y-1/2 after:bg-border-strong hover:after:opacity-0',
                  )}
                >
                  <PluginBrandGlyph pluginId={tab.pluginId} icon={tab.icon} size={14} />
                  {tab.title}
                </TabsTrigger>
              );
            })}
          </TabsList>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {activeTab === 'snapshot' && (
            <ActionTooltip label="刷新 Agent 快照" side="bottom">
              <IconButton
                size="icon-xs"
                aria-label="刷新 Agent 快照"
                disabled={!running || snapshotLoading}
                onClick={onRefreshSnapshot}
              >
                <Icon name="RotateClockwise" className={snapshotLoading ? 'animate-spin' : undefined} />
              </IconButton>
            </ActionTooltip>
          )}
          {activeTab === 'storage' && onRefreshCookies && (
            <ActionTooltip label="刷新 Cookie 列表" side="bottom">
              <IconButton size="icon-xs" aria-label="刷新 Cookie 列表" disabled={!running} onClick={onRefreshCookies}>
                <Icon name="RotateClockwise" />
              </IconButton>
            </ActionTooltip>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <IconButton
                  size="icon-xs"
                  variant={tabsOverflowing || dock === 'right' ? 'secondary' : 'ghost'}
                  data-slot="inspector-tab-overflow-trigger"
                  data-overflow={tabsOverflowing ? 'true' : 'false'}
                  aria-label="全部工作台面板"
                  title="切换全部工作台面板"
                />
              }
            >
              <Icon name="ChevronDown" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" data-inspector-overflow-menu="" className="min-w-44">
              <DropdownMenuGroup>
                <DropdownMenuLabel>内置调试</DropdownMenuLabel>
                {builtinTabItems.map((item) => (
                  <DropdownMenuItem
                    key={item.id}
                    disabled={item.disabled}
                    onClick={() => onTabChange(item.id)}
                    className="justify-between gap-2"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                      <span className="truncate">{item.label}</span>
                      {item.badge}
                    </span>
                    {activeTab === item.id && <Icon name="Check" className="size-3.5 shrink-0 text-accent-text" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
              {pluginTabs.length > 0 && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>插件伴随</DropdownMenuLabel>
                    {pluginTabs.map((tab) => {
                      const value = getPluginTabValue(tab);
                      return (
                        <DropdownMenuItem
                          key={value}
                          disabled={!running}
                          data-kubai-trigger=""
                          onClick={() => onTabChange(value)}
                          className="justify-between gap-2"
                        >
                          <span className="flex min-w-0 items-center gap-1.5 truncate">
                            <PluginBrandGlyph pluginId={tab.pluginId} icon={tab.icon} size={15} />
                            <span className="truncate">{tab.title}</span>
                          </span>
                          {activeTab === value && <Icon name="Check" className="size-3.5 shrink-0 text-accent-text" />}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuGroup>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          {onToggleDock && (
            <ActionTooltip label={dock === 'bottom' ? '切到右侧停靠' : '切到底部停靠'} side="bottom">
              <IconButton
                size="icon-xs"
                variant="ghost"
                data-slot="inspector-dock-toggle"
                data-dock={dock}
                aria-label={dock === 'bottom' ? '切到右侧停靠' : '切到底部停靠'}
                onClick={onToggleDock}
              >
                <Icon name={dock === 'bottom' ? 'DockRight' : 'DockBottom'} />
              </IconButton>
            </ActionTooltip>
          )}

          {onToggleMaximize && (
            <ActionTooltip label={maximized ? '还原检查器尺寸' : '最大化检查器'} side="bottom">
              <IconButton
                size="icon-xs"
                variant="ghost"
                data-slot="inspector-maximize-toggle"
                aria-label={maximized ? '还原面板' : '最大化面板'}
                aria-pressed={maximized}
                onClick={onToggleMaximize}
              >
                <Icon name={maximized ? 'Minimize' : 'Maximize'} />
              </IconButton>
            </ActionTooltip>
          )}

          {onClose && (
            <ActionTooltip label="关闭检查器" side="bottom">
              <IconButton
                size="icon-xs"
                variant="ghost"
                data-slot="inspector-close"
                aria-label="关闭检查器"
                onClick={onClose}
              >
                <Icon name="X" />
              </IconButton>
            </ActionTooltip>
          )}
        </div>
      </div>

      <TabsContent value="events" className="flex min-h-0 flex-col">
        <EventsInspectorPanel
          totalCount={events.length}
          events={filteredEvents}
          actorFilter={eventActorFilter}
          onlyCurrentEnv={onlyCurrentEnv}
          onToggleOnlyCurrentEnv={current ? () => setOnlyCurrentEnv((prev) => !prev) : undefined}
          query={eventQuery}
          expandedEventId={expandedEventId}
          wide={wide}
          onActorFilterChange={setEventActorFilter}
          onQueryChange={setEventQuery}
          onToggleExpand={(id) => setExpandedEventId((prev) => (prev === id ? null : id))}
        />
      </TabsContent>

      <TabsContent value="snapshot" className="min-h-0">
        <SnapshotInspectorPanel
          loading={snapshotLoading}
          running={Boolean(running)}
          snapshot={snapshot}
          onRefresh={onRefreshSnapshot}
        />
      </TabsContent>

      <TabsContent value="console" className="flex min-h-0 flex-col">
        <ConsoleInspectorPanel entries={consoleEntries} wide={wide} />
      </TabsContent>

      {pluginTabs.map((tab) => {
        const value = getPluginTabValue(tab);
        return (
          <TabsContent key={value} value={value} className="min-h-0">
            <ScrollArea className="h-full">
              <div className="p-3">
                <PluginSurfaceHost
                  pluginId={tab.pluginId}
                  title={tab.title}
                  Component={tab.component}
                  props={{
                    pluginId: tab.pluginId,
                    environmentId,
                    space,
                    url,
                    openPluginPage: (surfaceId) => {
                      if (surfaceId) onOpenPluginPage?.(tab.pluginId, surfaceId);
                    },
                  }}
                />
              </div>
            </ScrollArea>
          </TabsContent>
        );
      })}

      <TabsContent value="network" className="flex min-h-0 flex-col">
        <NetworkInspectorPanel entries={networkEntries} wide={wide} onOpenRules={() => onTabChange('rules')} />
      </TabsContent>

      <TabsContent value="rules" className="min-h-0">
        <ScrollArea className="h-full">
          <NetRulesPanel rules={netRules} hits={netHits} onToggle={onNetRuleToggle} />
        </ScrollArea>
      </TabsContent>

      <TabsContent value="storage" className="min-h-0">
        <StorageInspectorPanel cookies={cookies} onRefresh={onRefreshCookies} />
      </TabsContent>
    </Tabs>
  );
}
