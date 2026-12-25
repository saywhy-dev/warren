import { Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { StatusDot } from '@/components/ui/status-dot';
import { cn, isImeEvent } from '@/lib/utils';
import type { Environment, EnvironmentThumbnailItem } from '@shared/types';
import { FleetCompactRow, FleetPreviewCard, type FleetCardCallbacks } from './fleet-wall-card';
import {
  FLEET_PADDING_X,
  FLEET_PREVIEW_ROW_GAP,
  isFleetFilter,
  resolveCardTarget,
  thumbCacheKey,
  type BucketKey,
  type FleetEnvLocation,
  type FleetFilter,
  type FleetSectionLayout,
  type FleetVirtualRow,
} from './fleet-wall-model';

const SECTION_META: Record<
  'attention' | 'agent' | 'running',
  { slot: string; aria: string; title: string; variant: 'warning' | 'info' | 'secondary' }
> = {
  attention: { slot: 'fleet-group-attention', aria: '需人工处理', title: '需人工处理', variant: 'warning' },
  agent: { slot: 'fleet-group-agent', aria: 'Agent 任务与控制态', title: 'Agent 任务与控制态', variant: 'info' },
  running: { slot: 'fleet-group-running', aria: '运行中但空闲', title: '运行中 · 空闲', variant: 'secondary' },
};

function SectionHeader({ tier, count }: { tier: 'attention' | 'agent' | 'running'; count: number }) {
  const meta = SECTION_META[tier];
  return (
    <div className="flex h-[28px] items-center gap-2">
      {tier === 'attention' && <Icon name="AlertTriangle" className="size-3.5 text-[var(--warning)]" />}
      {tier === 'agent' && <Icon name="Robot" className="size-3.5 text-[var(--accent-text)]" />}
      {tier === 'running' && <StatusDot tone="success" />}
      <h2 className="text-xs font-semibold text-foreground">{meta.title}</h2>
      <Badge variant={meta.variant} className="h-[18px] px-1.5 font-mono tabular-nums">
        {count}
      </Badge>
    </div>
  );
}

interface FleetWallToolbarProps {
  filterIdPrefix: string;
  filter: FleetFilter;
  filterChips: ReadonlyArray<{ id: FleetFilter; label: string; count: number }>;
  query: string;
  refreshing: boolean;
  captureCount: number;
  environmentCount: number;
  onSetFilter: (next: FleetFilter) => void;
  onSetQuery: (next: string) => void;
  onManualRefresh: () => void;
  onClose: () => void;
}

export function FleetWallToolbar({
  filterIdPrefix,
  filter,
  filterChips,
  query,
  refreshing,
  captureCount,
  environmentCount,
  onSetFilter,
  onSetQuery,
  onManualRefresh,
  onClose,
}: FleetWallToolbarProps) {
  return (
    <>
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="Desktop" className="size-4 text-foreground" />
          <h1 className="text-[15px] leading-5 font-semibold tracking-[-0.01em] text-foreground">实时巡检墙</h1>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            data-slot="fleet-refresh-button"
            disabled={refreshing || captureCount === 0}
            onClick={onManualRefresh}
          >
            <Icon name="Refresh" className={cn('size-3.5', refreshing && 'animate-spin')} />
            刷新画面
          </Button>
          <Button size="sm" variant="ghost" data-slot="fleet-back-button" onClick={onClose}>
            {environmentCount === 0 ? '返回工作区' : '返回当前环境'}
          </Button>
        </div>
      </header>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-sheet-inset/50 px-4 py-2">
        <RadioGroup
          aria-label="筛选巡检任务"
          value={filter}
          onValueChange={(nextValue) => {
            if (isFleetFilter(nextValue)) onSetFilter(nextValue);
          }}
          className="flex w-auto flex-wrap items-center gap-1 p-0.5"
        >
          {filterChips.map((chip) => {
            const active = filter === chip.id;
            const labelId = `${filterIdPrefix}-${chip.id}`;
            return (
              <label
                key={chip.id}
                className={cn(
                  'relative inline-flex h-[var(--control-height-compact)] cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[12px] leading-none font-medium transition-none select-none',
                  active
                    ? 'border-surface-selected-border bg-surface-selected text-foreground'
                    : 'border-transparent bg-transparent text-text-secondary hover:bg-control-hover hover:text-foreground',
                  chip.id === 'attention' && chip.count > 0 && !active && 'text-warning-text',
                )}
              >
                <RadioGroupItem
                  value={chip.id}
                  data-slot={`fleet-filter-${chip.id}`}
                  data-active={active ? 'true' : undefined}
                  aria-labelledby={labelId}
                  className="absolute inset-0 z-0 aspect-auto size-full h-full w-full rounded-full border-0 bg-transparent opacity-100 shadow-none after:hidden focus-visible:border-0 focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)] data-checked:border-0 data-checked:bg-transparent [&_[data-slot=radio-group-indicator]]:hidden"
                />
                <span id={labelId} className="pointer-events-none relative z-10 inline-flex items-center gap-1.5">
                  <span>{chip.label}</span>
                  <span className="font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums">
                    {chip.count}
                  </span>
                </span>
              </label>
            );
          })}
        </RadioGroup>

        <div className="relative w-full max-w-[260px]">
          <Icon
            name="Search"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            size="sm"
            value={query}
            onChange={(event) => onSetQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeEvent(event)) return;
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                event.stopPropagation();
                onSetQuery('');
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
              onClick={() => onSetQuery('')}
              className="absolute top-1/2 right-2 flex size-4 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <Icon name="X" className="size-3" />
            </button>
          )}
        </div>
      </div>
    </>
  );
}

interface FleetVirtualSectionProps {
  section: FleetSectionLayout;
  rows: FleetVirtualRow[];
  anchorCard: { env: Environment; location: FleetEnvLocation } | null;
  viewportWidth: number;
  count: number;
  showInactiveRows: boolean;
  filter: FleetFilter;
  selected?: string;
  thumbnails: Record<string, EnvironmentThumbnailItem>;
  callbacks: FleetCardCallbacks;
  onToggleInactive: (expanded: boolean) => void;
}

export function FleetVirtualSection({
  section,
  rows,
  anchorCard,
  viewportWidth,
  count,
  showInactiveRows,
  filter,
  selected,
  thumbnails,
  callbacks,
  onToggleInactive,
}: FleetVirtualSectionProps) {
  const renderCard = (env: Environment, tier: BucketKey) => {
    if (tier === 'inactive') {
      return (
        <FleetCompactRow
          key={env.id}
          env={env}
          filter={filter}
          isSelected={env.id === selected}
          callbacks={callbacks}
        />
      );
    }
    const cardTarget = resolveCardTarget(env, filter);
    return (
      <FleetPreviewCard
        key={env.id}
        env={env}
        tier={tier}
        filter={filter}
        isSelected={env.id === selected}
        rawThumb={thumbnails[thumbCacheKey(env.id, cardTarget.space)]}
        callbacks={callbacks}
      />
    );
  };

  const anchorForSection = anchorCard && anchorCard.location.tier === section.tier ? anchorCard : null;
  const renderAnchor = () => {
    if (!anchorForSection) return null;
    const { env, location } = anchorForSection;
    const innerW = Math.max(240, viewportWidth - FLEET_PADDING_X);
    const colW =
      location.row.kind === 'compact'
        ? innerW
        : (innerW - Math.max(0, location.row.cols - 1) * FLEET_PREVIEW_ROW_GAP) / Math.max(1, location.row.cols);
    const left = location.row.kind === 'compact' ? 0 : location.colIndex * (colW + FLEET_PREVIEW_ROW_GAP);
    return (
      <div
        key={`anchor:${env.id}`}
        data-slot="fleet-anchor-card"
        style={{
          position: 'absolute',
          top: location.row.top,
          left,
          width: location.row.kind === 'compact' ? '100%' : colW,
          minHeight: location.row.height,
        }}
        className={location.row.kind === 'grid' ? 'flex flex-col [&>*]:flex-1' : undefined}
      >
        {renderCard(env, section.tier)}
      </div>
    );
  };

  const body = (
    <div className="relative w-full" style={{ height: section.bodyHeight }}>
      {rows.map((row) =>
        row.kind === 'compact' ? (
          <div
            key={row.key}
            data-slot="fleet-virtual-row"
            data-virtual-row-key={row.key}
            data-row-kind="compact"
            style={{ position: 'absolute', top: row.top, left: 0, right: 0, minHeight: row.height }}
          >
            {renderCard(row.envs[0]!, 'inactive')}
          </div>
        ) : (
          <div
            key={row.key}
            data-slot="fleet-virtual-row"
            data-virtual-row-key={row.key}
            data-row-kind="grid"
            style={{
              position: 'absolute',
              top: row.top,
              left: 0,
              right: 0,
              minHeight: row.height,
              display: 'grid',
              gridTemplateColumns: `repeat(${row.cols}, minmax(0, 1fr))`,
              gap: FLEET_PREVIEW_ROW_GAP,
            }}
          >
            {row.envs.map((env) => renderCard(env, row.tier))}
          </div>
        ),
      )}
      {renderAnchor()}
    </div>
  );

  if (section.tier === 'inactive') {
    return (
      <section data-slot="fleet-group-inactive" aria-label="已休眠与已停止" className="flex flex-col gap-2">
        <button
          type="button"
          data-slot="fleet-inactive-toggle"
          aria-expanded={showInactiveRows}
          onClick={() => onToggleInactive(showInactiveRows)}
          className="flex h-[28px] w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--control-radius)] px-1 text-left outline-none hover:bg-surface-hover focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]"
        >
          <span className="inline-flex items-center gap-2">
            <Icon name={showInactiveRows ? 'ChevronDown' : 'ChevronRight'} className="size-3.5 text-muted-foreground" />
            <span className="text-xs font-semibold text-foreground">已休眠与已停止</span>
            <Badge variant="secondary" className="h-[18px] px-1.5 font-mono tabular-nums">
              {count}
            </Badge>
          </span>
          <span className="text-[11px] text-muted-foreground">
            {showInactiveRows ? '紧凑列表 · 唤醒时页面重新加载' : '已折叠 · 点击展开'}
          </span>
        </button>
        {showInactiveRows && body}
      </section>
    );
  }

  const meta = SECTION_META[section.tier];
  return (
    <section data-slot={meta.slot} aria-label={meta.aria} className="flex flex-col gap-2">
      <SectionHeader tier={section.tier} count={count} />
      {body}
    </section>
  );
}
