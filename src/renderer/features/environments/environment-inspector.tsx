import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { PluginSurfaceHost } from '@/app/plugin-surfaces';
import { ActionTooltip } from '@/components/action-tooltip';
import { Icon } from '@/components/icons';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { Badge } from '@/components/ui/badge';
import { Button, IconButton } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { formatBytes, formatLocalTime } from '@/lib/format';
import { hostEnvApi } from '@/lib/host-bridge';
import { cn } from '@/lib/utils';
import type { PluginInspectorTab } from '@/lib/plugin-sdk-types';
import { telemetryActions, useTelemetryState } from '@/state/telemetry-store';
import type {
  ConsoleEntry,
  CookieSummary,
  Environment,
  EventRecord,
  NetHit,
  NetRule,
  OverlayMenuBadge,
  OverlayMenuGroup,
  PageKey,
  SpaceId,
  SpaceLayoutMode,
  TelemetryEnvStats,
  TelemetryHealthState,
  VersionedSnapshotResult,
} from '@shared/types';
import {
  ConsoleInspectorPanel,
  EventsInspectorPanel,
  NetRulesPanel,
  NetworkInspectorPanel,
  SnapshotInspectorPanel,
  type NetworkEntryDetail,
} from './inspector-panels';
import { StorageInspectorPanel } from './storage-inspector-panel';

interface Props {
  current?: Environment;
  events: EventRecord[];
  snapshot?: VersionedSnapshotResult;
  snapshotLoading: boolean;
  snapshotError?: string;
  consoleEntries: ConsoleEntry[];
  networkEntries: NetworkEntryDetail[];
  netRules: NetRule[];
  netHits: NetHit[];
  /** 存储页：cookie 元数据（没有值）；undefined = 还没读过 */
  cookies?: CookieSummary[];
  cookiesLoading?: boolean;
  cookiesError?: string;
  onNetRuleToggle: (ruleId: string, enabled: boolean) => void;
  activeTab: string;
  onTabChange: (tab: string) => void;
  onRefreshSnapshot: () => void;
  onRefreshCookies?: () => void;
  pluginTabs?: PluginInspectorTab[];
  environmentId?: string;
  space?: SpaceId;
  activeTabId?: string;
  documentVersion?: number;
  pageKey?: PageKey;
  layoutMode?: SpaceLayoutMode;
  url?: string;
  onOpenPluginPage?: (pluginId: string, surfaceId: string) => void;
  dock?: 'bottom' | 'right';
  onToggleDock?: () => void;
  maximized?: boolean;
  onToggleMaximize?: () => void;
  onClose?: () => void;
  consoleHistoryTruncated?: boolean;
  networkHistoryTruncated?: boolean;
  telemetryStats?: TelemetryEnvStats;
  telemetryHealth?: TelemetryHealthState;
  onClearTelemetry?: (envId: string) => void | Promise<boolean | void>;
  onRetryTelemetryWrites?: () => void | Promise<TelemetryHealthState | null | void>;
}

function TelemetryBudgetHeader({
  envId,
  truncated,
  stats,
  health,
  confirmingClear,
  clearing,
  retrying,
  onStartClear,
  onCancelClear,
  onConfirmClear,
  onRetryWrites,
}: {
  envId?: string;
  truncated: boolean;
  stats?: TelemetryEnvStats;
  health?: TelemetryHealthState;
  confirmingClear: boolean;
  clearing: boolean;
  retrying: boolean;
  onStartClear: () => void;
  onCancelClear: () => void;
  onConfirmClear: () => void;
  onRetryWrites: () => void;
}) {
  const showHealthAlert = Boolean(health && (health.circuitOpen || health.droppedWrites > 0));
  const summaryParts: string[] = ['范围：当前环境全部标签'];
  if (stats) {
    summaryParts.push(`${stats.rowCount.toLocaleString()} 条 · ${formatBytes(stats.totalBytes)}`);
  }

  return (
    <div className="flex shrink-0 flex-col">
      <div
        data-slot="inspector-scope-banner"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-sheet-inset/50 px-3 py-1 text-[length:var(--font-size-micro)] text-muted-foreground"
      >
        <span className="truncate">{summaryParts.join(' · ')}</span>
        {envId && !confirmingClear && (
          <Button
            size="xs"
            variant="ghost"
            data-slot="inspector-clear-telemetry"
            className="h-5 px-1.5 text-[length:var(--font-size-micro)] text-muted-foreground hover:text-foreground"
            onClick={onStartClear}
          >
            <Icon name="Trash" className="size-3" />
            清空此环境诊断日志
          </Button>
        )}
        {envId && confirmingClear && (
          <div
            data-slot="inspector-clear-telemetry-confirm-bar"
            className="flex flex-wrap items-center gap-1.5 text-[length:var(--font-size-micro)]"
          >
            <span className="text-warning-text">仅清空诊断日志，保留环境配置、标签与登录态</span>
            <Button
              size="xs"
              variant="destructive"
              data-slot="inspector-clear-telemetry-confirm"
              disabled={clearing}
              className="h-5 px-1.5 text-[length:var(--font-size-micro)]"
              onClick={onConfirmClear}
            >
              {clearing ? '清空中…' : '确认清空'}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              data-slot="inspector-clear-telemetry-cancel"
              disabled={clearing}
              className="h-5 px-1.5 text-[length:var(--font-size-micro)]"
              onClick={onCancelClear}
            >
              取消
            </Button>
          </div>
        )}
      </div>

      {truncated && (
        <div
          data-slot="inspector-telemetry-truncated"
          className="flex shrink-0 items-center gap-1.5 border-b border-border/60 bg-sheet-inset px-3 py-1 text-[length:var(--font-size-micro)] text-muted-foreground"
        >
          <Icon name="Info" className="size-3.5 shrink-0 text-subtle-foreground" />
          <span>早期日志已按环境容量上限（6,000 条 / 16 MiB / 7 天）自动滚动清理</span>
        </div>
      )}

      {showHealthAlert && health && (
        <div
          role="alert"
          data-slot="inspector-telemetry-health-alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-warning/35 bg-warning-soft px-3 py-1.5 text-[length:var(--font-size-micro)] text-warning-text"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Icon name="AlertTriangle" className="size-3.5 shrink-0" />
            <span>
              {health.circuitOpen
                ? `诊断日志写入已降级熔断${health.droppedWrites > 0 ? `（已丢弃 ${health.droppedWrites} 条）` : ''}`
                : `近期有 ${health.droppedWrites} 条诊断日志未能写入`}
            </span>
          </span>
          <Button
            size="xs"
            variant="outline"
            data-slot="inspector-retry-telemetry-writes"
            disabled={retrying}
            className="h-5 shrink-0 px-2 text-[length:var(--font-size-micro)]"
            onClick={onRetryWrites}
          >
            <Icon name="Refresh" className={cn('size-3', retrying && 'animate-spin')} />
            {retrying ? '重试中…' : '重试写入'}
          </Button>
        </div>
      )}
    </div>
  );
}

function getPluginTabValue(tab: PluginInspectorTab): string {
  return `plugin:${tab.pluginId}:${tab.id}`;
}

function resolveEffectiveInspectorTab(activeTab: string, pluginTabs: PluginInspectorTab[], running: boolean): string {
  if (running || !activeTab.startsWith('plugin:')) return activeTab;
  const matched = pluginTabs.find((tab) => getPluginTabValue(tab) === activeTab);
  if (matched && matched.requiresRunning !== false) {
    return 'events';
  }
  return activeTab;
}

function InspectorTabOverflowMenu({
  builtinTabItems,
  pluginTabs,
  activeTab,
  running,
  tabsOverflowing,
  dock,
  onTabChange,
}: {
  builtinTabItems: ReadonlyArray<{
    id: string;
    label: string;
    disabled: boolean;
    badge: React.ReactNode;
    menuBadge?: OverlayMenuBadge;
  }>;
  pluginTabs: PluginInspectorTab[];
  activeTab: string;
  running: boolean;
  tabsOverflowing: boolean;
  dock: 'bottom' | 'right';
  onTabChange: (tab: string) => void;
}) {
  const handleOpenMenu = (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const groups: OverlayMenuGroup[] = [
      {
        label: '内置调试',
        items: builtinTabItems.map((item) => ({
          id: item.id,
          label: item.label,
          checked: activeTab === item.id,
          disabled: item.disabled,
          ...(item.menuBadge ? { badge: item.menuBadge } : {}),
        })),
      },
    ];
    if (pluginTabs.length > 0) {
      groups.push({
        label: '插件伴随',
        items: pluginTabs.map((tab) => {
          const value = getPluginTabValue(tab);
          return {
            id: value,
            label: tab.title,
            checked: activeTab === value,
            disabled: tab.requiresRunning !== false && !running,
            plugin: { pluginId: tab.pluginId, icon: tab.icon },
          };
        }),
      });
    }
    void hostEnvApi
      .openOverlay<string>({
        kind: 'menu',
        anchor: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        align: 'end',
        side: 'bottom',
        groups,
      })
      .then((picked) => {
        if (picked) onTabChange(picked);
      })
      .catch((err) => {
        console.warn('[inspector] open overflow menu failed:', err instanceof Error ? err.message : String(err));
      });
  };
  return (
    <IconButton
      size="icon-xs"
      variant={tabsOverflowing || dock === 'right' ? 'secondary' : 'ghost'}
      data-slot="inspector-tab-overflow-trigger"
      data-overflow={tabsOverflowing ? 'true' : 'false'}
      aria-label="全部工作台面板"
      aria-haspopup="menu"
      title="切换全部工作台面板"
      onClick={handleOpenMenu}
    >
      <Icon name="ChevronDown" />
    </IconButton>
  );
}

function resolveSnapshotSourceLabel(
  effectiveSnapshot: VersionedSnapshotResult | undefined,
  effectiveSnapshotError: string | undefined,
  snapshotLoading: boolean,
  space: SpaceId,
  activeTabId?: string,
): string {
  const srcSpace = effectiveSnapshot?.actualKey?.spaceId ?? space;
  const parts = [srcSpace === 'agent' ? 'Agent 空间' : '我的空间'];
  const srcTab = effectiveSnapshot?.actualKey?.tabId ?? activeTabId;
  if (srcTab) parts.push(`标签 ${srcTab}`);
  if (effectiveSnapshot?.capturedAt) {
    const clock = formatLocalTime(effectiveSnapshot.capturedAt);
    if (clock) parts.push(`采集于 ${clock}`);
  } else if (effectiveSnapshotError) {
    parts.push(effectiveSnapshotError);
  } else if (snapshotLoading) {
    parts.push('正在采集…');
  } else {
    parts.push('尚未采集');
  }
  return parts.join(' · ');
}

function doesSnapshotMatchTarget(
  snapshot: VersionedSnapshotResult | undefined,
  expectedEnvId: string | undefined,
  space: SpaceId,
  activeTabId?: string,
  documentVersion?: number,
): boolean {
  if (!snapshot) return true;
  if (!snapshot.actualKey) return activeTabId === undefined && documentVersion === undefined;
  if (expectedEnvId && snapshot.actualKey.envId !== expectedEnvId) return false;
  if (snapshot.actualKey.spaceId !== space) return false;
  if (activeTabId && snapshot.actualKey.tabId !== activeTabId) return false;
  if (documentVersion !== undefined && snapshot.actualKey.documentVersion !== documentVersion) return false;
  return true;
}

function buildBuiltinTabItems(opts: {
  running: boolean;
  errorCount: number;
  networkErrorCount: number;
  networkCount: number;
  netRulesCount: number;
  cookiesCount: number;
}): Array<{
  id: string;
  label: string;
  disabled: boolean;
  badge: React.ReactNode;
  menuBadge?: OverlayMenuBadge;
}> {
  const { running, errorCount, networkErrorCount, networkCount, netRulesCount, cookiesCount } = opts;
  return [
    {
      id: 'events',
      label: 'Agent 轨迹',
      disabled: false,
      badge: null,
    },
    { id: 'snapshot', label: '快照', disabled: !running, badge: null, menuBadge: undefined },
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
      menuBadge: errorCount > 0 ? { text: String(errorCount), tone: 'danger', dot: true } : undefined,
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
            title={`共 ${networkCount} 条请求，其中 ${networkErrorCount} 条异常`}
            className="h-4 min-w-4 px-1.5 text-[10px] tabular-nums"
          >
            {networkErrorCount}
          </Badge>
        ) : networkCount > 0 ? (
          <Badge variant="secondary" className="h-4 min-w-4 px-1.5 text-[10px] tabular-nums">
            {networkCount}
          </Badge>
        ) : null,
      menuBadge:
        networkErrorCount > 0
          ? { text: String(networkErrorCount), tone: 'danger' }
          : networkCount > 0
            ? { text: String(networkCount), tone: 'neutral' }
            : undefined,
    },
    {
      id: 'rules',
      label: '拦截规则',
      disabled: !running,
      badge:
        netRulesCount > 0 ? (
          <Badge variant="secondary" className="h-4 min-w-4 px-1.5 text-[10px] tabular-nums">
            {netRulesCount}
          </Badge>
        ) : null,
      menuBadge: netRulesCount > 0 ? { text: String(netRulesCount), tone: 'neutral' } : undefined,
    },
    {
      id: 'storage',
      label: '存储',
      disabled: !running,
      badge:
        cookiesCount > 0 ? (
          <Badge variant="secondary" className="h-4 min-w-4 px-1.5 text-[10px] tabular-nums">
            {cookiesCount}
          </Badge>
        ) : null,
      menuBadge: cookiesCount > 0 ? { text: String(cookiesCount), tone: 'neutral' } : undefined,
    },
  ];
}

function buildEffectiveInspectorMeta(opts: {
  snapshot?: VersionedSnapshotResult;
  snapshotError?: string;
  snapshotLoading: boolean;
  targetEnvId?: string;
  space: SpaceId;
  activeTabId?: string;
  documentVersion?: number;
  consoleHistoryTruncated?: boolean;
  networkHistoryTruncated?: boolean;
  telemetryStats?: TelemetryEnvStats;
  telemetryHealth?: TelemetryHealthState;
  liveTelemetry?: {
    consoleHistoryTruncated: boolean;
    networkHistoryTruncated: boolean;
    telemetryStats?: TelemetryEnvStats;
    telemetryHealth?: TelemetryHealthState;
  };
}) {
  const effectiveStats = opts.telemetryStats ?? opts.liveTelemetry?.telemetryStats;
  const effectiveHealth = opts.telemetryHealth ?? effectiveStats?.health ?? opts.liveTelemetry?.telemetryHealth;
  const hasTruncated = (effectiveStats?.truncatedCount ?? 0) > 0;
  const effectiveConsoleTruncated =
    (opts.consoleHistoryTruncated ?? opts.liveTelemetry?.consoleHistoryTruncated ?? false) || hasTruncated;
  const effectiveNetworkTruncated =
    (opts.networkHistoryTruncated ?? opts.liveTelemetry?.networkHistoryTruncated ?? false) || hasTruncated;
  const matches = doesSnapshotMatchTarget(
    opts.snapshot,
    opts.targetEnvId,
    opts.space,
    opts.activeTabId,
    opts.documentVersion,
  );
  const effectiveSnapshot = matches ? opts.snapshot : undefined;
  const effectiveSnapshotError = opts.snapshot && !matches ? '页面已切换或更新，请重新读取快照' : opts.snapshotError;
  const snapshotSourceLabel = resolveSnapshotSourceLabel(
    effectiveSnapshot,
    effectiveSnapshotError,
    opts.snapshotLoading,
    opts.space,
    opts.activeTabId,
  );
  return {
    effectiveStats,
    effectiveHealth,
    effectiveConsoleTruncated,
    effectiveNetworkTruncated,
    effectiveSnapshot,
    effectiveSnapshotError,
    snapshotSourceLabel,
  };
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
  snapshotError,
  consoleEntries,
  networkEntries,
  netRules,
  netHits,
  cookies,
  cookiesLoading,
  cookiesError,
  onNetRuleToggle,
  activeTab,
  onTabChange,
  onRefreshSnapshot,
  onRefreshCookies,
  pluginTabs = [],
  environmentId,
  space = 'person',
  activeTabId,
  documentVersion,
  pageKey,
  layoutMode,
  url = '',
  onOpenPluginPage,
  dock = 'bottom',
  onToggleDock,
  maximized = false,
  onToggleMaximize,
  onClose,
  consoleHistoryTruncated,
  networkHistoryTruncated,
  telemetryStats,
  telemetryHealth,
  onClearTelemetry,
  onRetryTelemetryWrites,
}: Props) {
  const telemetry = useTelemetryState();
  const targetEnvId = current?.id ?? environmentId;
  const liveTelemetry = targetEnvId && telemetry.envId === targetEnvId ? telemetry : undefined;
  const {
    effectiveStats,
    effectiveHealth,
    effectiveConsoleTruncated,
    effectiveNetworkTruncated,
    effectiveSnapshot,
    effectiveSnapshotError,
    snapshotSourceLabel,
  } = buildEffectiveInspectorMeta({
    snapshot,
    snapshotError,
    snapshotLoading,
    targetEnvId,
    space,
    activeTabId,
    documentVersion,
    consoleHistoryTruncated,
    networkHistoryTruncated,
    telemetryStats,
    telemetryHealth,
    liveTelemetry,
  });

  const [confirmClearEnvId, setConfirmClearEnvId] = useState<string | null>(null);
  const [clearingTelemetry, setClearingTelemetry] = useState(false);
  const [retryingWrites, setRetryingWrites] = useState(false);

  const handleConfirmClearTelemetry = useCallback(async () => {
    if (!targetEnvId) return;
    setClearingTelemetry(true);
    try {
      if (onClearTelemetry) await onClearTelemetry(targetEnvId);
      else await telemetryActions.clearEnvTelemetry(targetEnvId);
      setConfirmClearEnvId(null);
    } finally {
      setClearingTelemetry(false);
    }
  }, [targetEnvId, onClearTelemetry]);

  const handleRetryWrites = useCallback(async () => {
    setRetryingWrites(true);
    try {
      if (onRetryTelemetryWrites) await onRetryTelemetryWrites();
      else await telemetryActions.retryTelemetryWrites();
    } finally {
      setRetryingWrites(false);
    }
  }, [onRetryTelemetryWrites]);

  const running = Boolean(current?.status === 'running');
  const effectiveActiveTab = resolveEffectiveInspectorTab(activeTab, pluginTabs, running);
  const wide = dock === 'bottom' || maximized;
  const errorCount = consoleEntries.filter((entry) => entry.level === 'error').length;
  const networkErrorCount = networkEntries.filter((entry) => entry.status === 0 || entry.status >= 400).length;
  const spaceLabel = space === 'agent' ? 'Agent 空间' : '我的空间';
  const refreshSnapshotLabel = space === 'agent' ? '刷新 Agent 快照' : '刷新我的空间快照';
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

  const builtinTabItems = buildBuiltinTabItems({
    running,
    errorCount,
    networkErrorCount,
    networkCount: networkEntries.length,
    netRulesCount: netRules.length,
    cookiesCount: cookies?.length ?? 0,
  });

  return (
    <Tabs
      value={effectiveActiveTab}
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
              const isSelected = effectiveActiveTab === item.id;
              const nextIsSelected = builtinTabItems[idx + 1]?.id === effectiveActiveTab;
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
              const isSelected = effectiveActiveTab === value;
              const nextTab = pluginTabs[pIdx + 1];
              const nextIsSelected = nextTab ? effectiveActiveTab === getPluginTabValue(nextTab) : false;
              return (
                <TabsTrigger
                  key={value}
                  value={value}
                  disabled={tab.requiresRunning !== false && !running}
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
            <ActionTooltip label={refreshSnapshotLabel} side="bottom">
              <IconButton
                size="icon-xs"
                aria-label={refreshSnapshotLabel}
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

          <InspectorTabOverflowMenu
            builtinTabItems={builtinTabItems}
            pluginTabs={pluginTabs}
            activeTab={activeTab}
            running={running}
            tabsOverflowing={tabsOverflowing}
            dock={dock}
            onTabChange={onTabChange}
          />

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

      <TabsContent value="snapshot" className="flex min-h-0 flex-col">
        <div
          data-slot="inspector-snapshot-source"
          data-space={effectiveSnapshot?.actualKey?.spaceId ?? space}
          className={cn(
            'flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-sheet-inset/50 px-3 py-1 text-[length:var(--font-size-micro)]',
            effectiveSnapshotError ? 'text-warning-text' : 'text-muted-foreground',
          )}
        >
          <span className="truncate">{snapshotSourceLabel}</span>
          <span className="shrink-0 text-subtle-foreground">来源：{spaceLabel}</span>
        </div>
        <div className="min-h-0 flex-1">
          <SnapshotInspectorPanel
            loading={snapshotLoading}
            running={Boolean(running)}
            snapshot={effectiveSnapshot}
            onRefresh={onRefreshSnapshot}
          />
        </div>
      </TabsContent>

      <TabsContent value="console" className="flex min-h-0 flex-col">
        <TelemetryBudgetHeader
          envId={targetEnvId}
          truncated={effectiveConsoleTruncated}
          stats={effectiveStats}
          health={effectiveHealth}
          confirmingClear={Boolean(targetEnvId && confirmClearEnvId === targetEnvId)}
          clearing={clearingTelemetry}
          retrying={retryingWrites}
          onStartClear={() => setConfirmClearEnvId(targetEnvId ?? null)}
          onCancelClear={() => setConfirmClearEnvId(null)}
          onConfirmClear={() => void handleConfirmClearTelemetry()}
          onRetryWrites={() => void handleRetryWrites()}
        />
        <ConsoleInspectorPanel entries={consoleEntries} wide={wide} />
      </TabsContent>

      {pluginTabs.map((tab) => {
        if (tab.requiresRunning !== false && !running) return null;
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
                    tabId: activeTabId,
                    documentVersion,
                    pageKey,
                    layoutMode,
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
        <TelemetryBudgetHeader
          envId={targetEnvId}
          truncated={effectiveNetworkTruncated}
          stats={effectiveStats}
          health={effectiveHealth}
          confirmingClear={Boolean(targetEnvId && confirmClearEnvId === targetEnvId)}
          clearing={clearingTelemetry}
          retrying={retryingWrites}
          onStartClear={() => setConfirmClearEnvId(targetEnvId ?? null)}
          onCancelClear={() => setConfirmClearEnvId(null)}
          onConfirmClear={() => void handleConfirmClearTelemetry()}
          onRetryWrites={() => void handleRetryWrites()}
        />
        <NetworkInspectorPanel entries={networkEntries} wide={wide} onOpenRules={() => onTabChange('rules')} />
      </TabsContent>

      <TabsContent value="rules" className="min-h-0">
        <ScrollArea className="h-full">
          <NetRulesPanel envId={targetEnvId} rules={netRules} hits={netHits} onToggle={onNetRuleToggle} />
        </ScrollArea>
      </TabsContent>

      <TabsContent value="storage" className="min-h-0">
        <StorageInspectorPanel
          cookies={cookies}
          cookiesLoading={cookiesLoading}
          cookiesError={cookiesError}
          onRefresh={onRefreshCookies}
        />
      </TabsContent>
    </Tabs>
  );
}
