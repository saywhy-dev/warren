import { useMemo } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button, IconButton } from '@/components/ui/button';
import { StatusDot, type StatusDotTone } from '@/components/ui/status-dot';
import { formatLimitMb, formatMemoryKb } from '@/lib/format';
import { cn } from '@/lib/utils';
import { environmentActions } from '@/state/environment-store';
import { cardSurfaceClass } from '@/theme/surface';
import { getSettingMeta, settingTargetClass } from './settings-registry';
import type { MemoryPressureLevel, MemorySnapshot } from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

const OVERVIEW_META = getSettingMeta('memory.overview');

const PRESSURE_META: Record<MemoryPressureLevel, { label: string; tone: StatusDotTone; badgeClass: string }> = {
  normal: {
    label: '水位正常',
    tone: 'success',
    badgeClass: 'bg-success-soft text-success-text',
  },
  elevated: {
    label: '内存偏高',
    tone: 'warning',
    badgeClass: 'bg-warning-soft text-warning-text',
  },
  high: {
    label: '高压警戒',
    tone: 'error',
    badgeClass: 'bg-danger-soft text-danger-text',
  },
};

interface Props {
  snapshot: MemorySnapshot | null;
  loading: boolean;
  busyAction: string | null;
  onRefresh: () => void;
  onRunAction: (key: string, fn: () => Promise<void>) => Promise<void>;
}

/** 内存总览卡片：PID 去重总内存、4 分类占比条（--chart-1..4 语义色）与一键释放动作。 */
export function MemoryOverviewCard({ snapshot, loading, busyAction, onRefresh, onRunAction }: Props) {
  const pressureMeta = PRESSURE_META[snapshot?.pressure ?? 'normal'];
  const totalKb = snapshot?.totalMemoryKb ?? 0;
  const hostPercent =
    snapshot && snapshot.systemTotalKb > 0 ? Math.min(100, (snapshot.totalMemoryKb / snapshot.systemTotalKb) * 100) : 0;

  const segments = useMemo(() => {
    if (!snapshot || totalKb <= 0) return [];
    const items: Array<{ key: string; label: string; kb: number; barClass: string; dotClass: string }> = [
      {
        key: 'environments',
        label: '环境页面',
        kb: snapshot.breakdown.environmentsKb,
        barClass: 'bg-[var(--chart-1)]',
        dotClass: 'bg-[var(--chart-1)]',
      },
      {
        key: 'plugins',
        label: '插件进程',
        kb: snapshot.breakdown.pluginsKb,
        barClass: 'bg-[var(--chart-2)]',
        dotClass: 'bg-[var(--chart-2)]',
      },
      {
        key: 'shell',
        label: '壳层与浮层',
        kb: snapshot.breakdown.shellKb,
        barClass: 'bg-[var(--chart-3)]',
        dotClass: 'bg-[var(--chart-3)]',
      },
      {
        key: 'system',
        label: '系统与 GPU',
        kb: snapshot.breakdown.systemKb,
        barClass: 'bg-[var(--chart-4)]',
        dotClass: 'bg-[var(--chart-4)]',
      },
    ];
    const raw = items.map((item) => ({
      ...item,
      percent: Math.round((item.kb / totalKb) * 1000) / 10,
    }));
    const nonZero = raw.filter((item) => item.kb > 0);
    const minBarWidth = 1.5;
    let deficit = 0;
    let surplusTotal = 0;
    for (const item of nonZero) {
      if (item.percent < minBarWidth) deficit += minBarWidth - item.percent;
      else surplusTotal += item.percent - minBarWidth;
    }
    return raw.map((item) => {
      if (item.kb <= 0) return { ...item, barWidth: 0 };
      if (item.percent < minBarWidth) return { ...item, barWidth: minBarWidth };
      if (deficit <= 0 || surplusTotal <= 0) return { ...item, barWidth: item.percent };
      const reduction = ((item.percent - minBarWidth) / surplusTotal) * deficit;
      return { ...item, barWidth: Math.max(minBarWidth, Math.round((item.percent - reduction) * 100) / 100) };
    });
  }, [snapshot, totalKb]);

  const confirmAndRun = async (
    key: string,
    title: string,
    description: string,
    confirmLabel: string,
    fn: () => Promise<void>,
  ) => {
    const confirmed = await hostEnvApi.openOverlay<boolean>({
      kind: 'confirm',
      title,
      description,
      confirmLabel,
    });
    if (!confirmed) return;
    await onRunAction(key, fn);
  };

  return (
    <div
      data-setting-id={OVERVIEW_META.id}
      tabIndex={-1}
      className={cn(cardSurfaceClass, settingTargetClass, 'flex flex-col gap-4')}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <span className="sr-only">{OVERVIEW_META.title}</span>
            <span className="text-xs font-medium text-muted-foreground">Warren 总内存（按 PID 去重）</span>
            <Badge variant="ghost" className={cn('gap-1.5 font-medium', pressureMeta.badgeClass)}>
              <StatusDot tone={pressureMeta.tone} />
              {pressureMeta.label}
            </Badge>
          </div>
          <div className="flex items-baseline gap-2.5">
            <span data-slot="memory-total" className="text-2xl font-semibold tracking-tight tabular-nums">
              {loading && !snapshot ? '采集中…' : formatMemoryKb(totalKb)}
            </span>
            {snapshot && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {snapshot.softLimitMb > 0 ? `软顶 ${formatLimitMb(snapshot.softLimitMb)} · ` : ''}
                占宿主机 {hostPercent.toFixed(1)}%（可用 {formatMemoryKb(snapshot.systemFreeKb)}）·{' '}
                {snapshot.counts.processCount} 进程
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">每 3s 采样</span>
          <IconButton variant="ghost" title="立即刷新快照" aria-label="立即刷新快照" onClick={onRefresh}>
            <Icon name="Refresh" className="size-3.5" />
          </IconButton>
        </div>
      </div>

      {/* 4 分类堆叠条 */}
      <div className="flex flex-col gap-2">
        <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-sheet-inset">
          {segments.map((seg) =>
            seg.kb > 0 ? (
              <div
                key={seg.key}
                data-slot={`memory-segment-${seg.key}`}
                style={{ width: `${seg.barWidth}%` }}
                title={`${seg.label}：${formatMemoryKb(seg.kb)} (${seg.percent}%)`}
                className={cn('h-full transition-[width] duration-300', seg.barClass)}
              />
            ) : null,
          )}
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {segments.map((seg) => (
            <div
              key={seg.key}
              className="flex items-center justify-between rounded-[var(--control-radius)] border border-border bg-canvas px-2.5 py-1.5 text-xs"
            >
              <span className="flex items-center gap-1.5 text-muted-foreground">
                <span className={cn('size-2 shrink-0 rounded-full', seg.dotClass)} />
                {seg.label}
              </span>
              <span className="font-mono font-medium tabular-nums">{formatMemoryKb(seg.kb)}</span>
            </div>
          ))}
        </div>
      </div>

      {/* 一键动作条 */}
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Button
          size="sm"
          variant="secondary"
          aria-busy={busyAction === 'hibernate-bg'}
          disabled={busyAction !== null || (snapshot?.reclaimableMemoryKb ?? 0) === 0}
          onClick={() =>
            void confirmAndRun(
              'hibernate-bg',
              '休眠全部后台环境？',
              '将释放所有未受保护后台环境的渲染内存；保留登录态与标签网址，未提交的表单内容可能丢失。',
              '休眠后台环境',
              async () => {
                await environmentActions.hibernateBackground();
              },
            )
          }
        >
          <Icon name="Zap" />
          {busyAction === 'hibernate-bg' ? '休眠中…' : '休眠全部后台环境'}
          {snapshot && snapshot.reclaimableMemoryKb > 0 && busyAction !== 'hibernate-bg' && (
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              约释放 {formatMemoryKb(snapshot.reclaimableMemoryKb)}
            </span>
          )}
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-busy={busyAction === 'sleep-tabs'}
          disabled={busyAction !== null}
          onClick={() =>
            void onRunAction('sleep-tabs', async () => {
              await environmentActions.sleepIdleTabs();
            })
          }
        >
          <Icon name="Stop" />
          {busyAction === 'sleep-tabs' ? '释放中…' : '释放非激活标签'}
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-busy={busyAction === 'clear-caches'}
          disabled={busyAction !== null}
          onClick={() =>
            void confirmAndRun(
              'clear-caches',
              '清理全部 HTTP 缓存？',
              '将清理所有环境的网页 HTTP 缓存（保留 Cookie 与登录态），下次访问站点时资源会重新加载。',
              '清理缓存',
              async () => {
                await environmentActions.clearAllCaches();
              },
            )
          }
        >
          <Icon name="Trash" />
          {busyAction === 'clear-caches' ? '清理中…' : '清理 HTTP 缓存（保留登录态）'}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-busy={busyAction === 'reclaim-shell'}
          disabled={busyAction !== null}
          onClick={() =>
            void onRunAction('reclaim-shell', async () => {
              const res = await hostEnvApi.reclaimShellSurfaces();
              if (res.reclaimed > 0) toast.success(`已回收 ${res.reclaimed} 个空闲浮层进程`);
              else toast.info('当前没有可回收的空闲浮层进程');
            })
          }
        >
          {busyAction === 'reclaim-shell' ? '回收中…' : '回收空闲浮层'}
        </Button>
      </div>
    </div>
  );
}
