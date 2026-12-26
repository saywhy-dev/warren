import type { MouseEvent } from 'react';
import { ActionTooltip } from '@/components/action-tooltip';
import { Icon } from '@/components/icons';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { Button, IconButton } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import { SidebarFooter, SidebarHeader, SidebarInput } from '@/components/ui/sidebar';
import { StatusDot, type StatusDotTone } from '@/components/ui/status-dot';
import { formatMemoryKb } from '@/lib/format';
import { hostEnvApi } from '@/lib/host-bridge';
import type { PluginRailPage } from '@/lib/plugin-sdk-types';
import { cn, isImeEvent } from '@/lib/utils';
import type { SettingsSection, StageRoute } from '@/state/navigation-store';
import type { MemorySnapshot } from '@shared/types';
import type { RefObject } from 'react';
import { createGroup } from './sidebar-model';

function dockItemClass(active: boolean, wrap = false): string {
  return cn(
    'h-[var(--control-height-icon)] justify-center gap-1 px-1.5 text-xs',
    wrap ? 'min-w-0 flex-1 basis-[calc(50%-2px)]' : 'min-w-0 flex-1 basis-0',
    active
      ? 'border-surface-selected-border bg-surface-selected font-medium text-foreground hover:bg-surface-selected'
      : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground',
  );
}

function compactDockItemClass(active: boolean): string {
  return cn(
    'relative size-8',
    active
      ? 'border-surface-selected-border bg-surface-selected text-foreground hover:bg-surface-selected'
      : 'text-muted-foreground hover:bg-surface-hover hover:text-foreground',
  );
}

interface SidebarSearchHeaderProps {
  compact: boolean;
  fleetActive: boolean;
  query: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onQueryChange: (next: string) => void;
  onToggleFleetWall?: () => void;
  onExpandFromCompact?: () => void;
  onToggleCompact?: () => void;
}

export function SidebarSearchHeader({
  compact,
  fleetActive,
  query,
  searchInputRef,
  onQueryChange,
  onToggleFleetWall,
  onExpandFromCompact,
  onToggleCompact,
}: SidebarSearchHeaderProps) {
  return (
    <SidebarHeader
      className={cn(
        'relative z-[1] flex shrink-0 items-center py-0',
        compact
          ? 'h-auto flex-col justify-center gap-1.5 px-1.5 pb-1.5'
          : 'h-[var(--shell-address-row-height)] flex-row pr-1 pl-3',
      )}
    >
      {compact ? (
        <div className="flex w-full flex-col items-center justify-center gap-1">
          {onToggleCompact && (
            <ActionTooltip label="展开侧栏" shortcut="⌘B" side="right">
              <IconButton
                variant="ghost"
                size="icon"
                data-slot="sidebar-toggle"
                aria-label="展开侧栏"
                aria-expanded={false}
                className="size-8"
                onClick={onToggleCompact}
              >
                <Icon name="PanelLeftOpen" />
              </IconButton>
            </ActionTooltip>
          )}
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
              onChange={(event) => onQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (isImeEvent(event)) return;
                if (event.key === 'Escape' && query) {
                  event.preventDefault();
                  event.stopPropagation();
                  onQueryChange('');
                }
              }}
              placeholder="搜索环境…"
              aria-label="搜索环境"
              className={cn(
                'h-[var(--control-size-md)] rounded-full border-0 bg-control pl-8 text-[13px] shadow-none hover:bg-control-active focus-visible:bg-control-active focus-visible:[box-shadow:inset_0_0_0_1px_var(--border-grouped)]',
                query ? 'pr-7' : 'pr-3',
              )}
            />
            {query && (
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="清空环境搜索"
                onClick={() => onQueryChange('')}
                className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-full"
              >
                <Icon name="X" className="size-3" />
              </IconButton>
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
  );
}

interface SidebarDockFooterProps {
  compact: boolean;
  ready: boolean;
  environmentCount: number;
  runningCount: number;
  memorySnap: MemorySnapshot | null;
  activeRoute: StageRoute;
  railPages: PluginRailPage[];
  activePluginPage?: PluginRailPage;
  onOpenMemoryQuick: (event: MouseEvent<HTMLButtonElement>) => void;
  onOpenPluginPage?: (pluginId: string, surfaceId: string) => void;
  onOpenSettings?: (section?: SettingsSection) => void;
}

export function SidebarDockFooter({
  compact,
  ready,
  environmentCount,
  runningCount,
  memorySnap,
  activeRoute,
  railPages,
  activePluginPage,
  onOpenMemoryQuick,
  onOpenPluginPage,
  onOpenSettings,
}: SidebarDockFooterProps) {
  const settingsActive = activeRoute === 'settings';
  const dockWrap = railPages.length > 2;
  const memoryTone: StatusDotTone =
    memorySnap?.pressure === 'high' ? 'error' : memorySnap?.pressure === 'elevated' ? 'warning' : 'idle';
  const memoryStatusText = memorySnap ? (memorySnap.pressure === 'normal' ? '内存正常' : '内存偏高') : '内存';

  if (compact) {
    return (
      <SidebarFooter className="relative z-[1] border-t border-border px-1.5 py-2">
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
            <IconButton
              type="button"
              variant="ghost"
              data-slot="sidebar-memory-capsule"
              aria-label="查看内存占用与一键休眠"
              onClick={onOpenMemoryQuick}
              className="relative size-8 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <Icon name="Activity" className="size-4" />
              <StatusDot tone={memoryTone} className="absolute top-1.5 right-1.5 ring-1 ring-sidebar" />
            </IconButton>
          </ActionTooltip>

          {(railPages.length > 0 || onOpenSettings) && (
            <>
              <Separator className="my-0.5 w-5" />
              <nav data-slot="sidebar-dock" aria-label="全局导航" className="flex flex-col items-center gap-1">
                {railPages.map((page) => {
                  const active =
                    activeRoute === 'pluginPage' &&
                    activePluginPage?.pluginId === page.pluginId &&
                    activePluginPage?.id === page.id;
                  return (
                    <ActionTooltip key={`${page.pluginId}:${page.id}`} label={page.title} side="right">
                      <IconButton
                        type="button"
                        variant="ghost"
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
                      </IconButton>
                    </ActionTooltip>
                  );
                })}
                {onOpenSettings && (
                  <ActionTooltip label="设置" side="right">
                    <IconButton
                      type="button"
                      variant="ghost"
                      data-slot="settings-trigger"
                      aria-label="设置"
                      aria-current={settingsActive ? 'page' : undefined}
                      onClick={() => onOpenSettings()}
                      className={compactDockItemClass(settingsActive)}
                    >
                      <Icon name="Settings" className="size-4" />
                    </IconButton>
                  </ActionTooltip>
                )}
              </nav>
            </>
          )}
        </div>
      </SidebarFooter>
    );
  }

  return (
    <SidebarFooter className="relative z-[1] gap-1.5 pr-1 pb-2.5 pl-3 pt-0">
      <Separator className="mb-1" />
      <div className="flex items-center px-1 text-[length:var(--font-size-micro)] leading-4 text-subtle-foreground tabular-nums">
        <span>
          {!ready && environmentCount === 0 ? '正在加载环境…' : `${runningCount} 运行 / ${environmentCount} 环境`}
        </span>
      </div>

      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-slot="sidebar-memory-capsule"
          title="查看内存占用与一键休眠"
          aria-label="查看内存占用与一键休眠"
          onClick={onOpenMemoryQuick}
          className="h-[var(--control-height-icon)] min-w-0 flex-1 justify-start gap-1.5 bg-control/80 px-2 text-[length:var(--font-size-micro)] font-normal text-muted-foreground hover:bg-control-hover hover:text-foreground"
        >
          <StatusDot tone={memoryTone} />
          <span className="min-w-0 truncate">{memoryStatusText}</span>
          {memorySnap && (
            <span className="ml-auto shrink-0 font-mono tabular-nums text-subtle-foreground">
              {formatMemoryKb(memorySnap.totalMemoryKb)}
            </span>
          )}
        </Button>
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
              <Button
                key={`${page.pluginId}:${page.id}`}
                type="button"
                variant="ghost"
                size="sm"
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
              </Button>
            );
          })}
          {onOpenSettings && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-slot="settings-trigger"
              aria-label="设置"
              aria-current={settingsActive ? 'page' : undefined}
              onClick={() => onOpenSettings()}
              className={dockItemClass(settingsActive, dockWrap)}
            >
              <Icon name="Settings" className="size-3.5 shrink-0" />
              <span className="truncate">设置</span>
            </Button>
          )}
        </nav>
      )}
    </SidebarFooter>
  );
}
