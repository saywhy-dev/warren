import { Icon } from '@/components/icons';
import { Button, IconButton } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Kbd } from '@/components/ui/kbd';
import { Spinner } from '@/components/ui/spinner';
import { WarrenMark } from '@/components/warren-mark';
import { HONEST_HIBERNATE_SUMMARY } from '@/lib/labels';
import { cn } from '@/lib/utils';
import { retryLoadEnvironments, useEnvironmentState } from '@/state/environment-store';
import { redactProxyUrl } from '@shared/redact';
import type { Environment, SpaceId, ViewportRect } from '@shared/types';
import { VIEWPORT_PRESET_SPECS, type SimulatedPageLayout } from '@shared/viewport-presets';

export function PanelExclusivityNoticeBar({
  collapsed,
  compact,
  onSwitchToBottomCoexist,
  onDismiss,
}: {
  collapsed: 'inspector' | 'devtools';
  compact: boolean;
  onSwitchToBottomCoexist: () => void;
  onDismiss: () => void;
}) {
  return (
    <output
      data-slot="panel-exclusivity-bar"
      className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border bg-sheet-inset px-3 text-xs text-foreground animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon name="Info" className="size-3.5 shrink-0 text-[var(--info)]" />
        <span className="truncate">
          {collapsed === 'inspector'
            ? '已收起右侧检查器为右侧 DevTools 留出空间'
            : '已收起右侧 DevTools 为右侧检查器留出空间'}
        </span>
        {!compact && (
          <span className="hidden truncate text-muted-foreground xl:inline">· 将检查器切到底部停靠即可并行查看</span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="xs" variant="outline" data-slot="panel-exclusivity-bottom-dock" onClick={onSwitchToBottomCoexist}>
          <Icon name="DockBottom" className="size-3.5" />
          改用底部停靠并行查看
        </Button>
        <IconButton size="icon-xs" variant="ghost" aria-label="关闭提示" onClick={onDismiss}>
          <Icon name="X" />
        </IconButton>
      </div>
    </output>
  );
}

export function StageEmptyPlaceholder({
  current,
  running,
  locked,
  activeSpaceId,
  isPinned = false,
  loadError,
  onRetryLoad,
  onStart,
  onTabCreate,
  onTogglePin,
}: {
  current?: Environment;
  running: boolean;
  locked: boolean;
  activeSpaceId: SpaceId;
  isPinned?: boolean;
  loadError?: string;
  onRetryLoad?: () => void;
  onStart: (id: string) => void;
  onTabCreate: (id: string, space: SpaceId) => void;
  onTogglePin?: (id: string, pinned: boolean, name?: string) => void;
}) {
  const { error: storeError } = useEnvironmentState();
  const effectiveLoadError = !current ? (loadError ?? storeError) : undefined;
  const handleRetryLoad = onRetryLoad ?? (() => void retryLoadEnvironments());
  const isStarting = current?.status === 'starting';
  const isDormant = current?.status === 'dormant';
  const isError = current?.status === 'error';

  return (
    <Empty className="absolute inset-0 border-0 pb-8">
      <EmptyHeader>
        <EmptyMedia className="relative mb-2">
          <div aria-hidden className="warren-brand-aura pointer-events-none absolute -inset-12 rounded-full" />
          <div className="relative flex size-16 items-center justify-center rounded-[var(--radius-xl)] border border-border-strong bg-grouped">
            <WarrenMark className="size-11" />
          </div>
        </EmptyMedia>
        <EmptyTitle>
          {!current
            ? effectiveLoadError
              ? '环境列表加载失败'
              : '还没有选择环境'
            : running
              ? '这个空间还没有标签'
              : isStarting
                ? `环境「${current.name}」正在启动…`
                : isDormant
                  ? `环境「${current.name}」已休眠`
                  : isError
                    ? `环境「${current.name}」启动异常`
                    : `环境「${current.name}」未启动`}
        </EmptyTitle>
        {!current && effectiveLoadError ? (
          <div className="mt-1 flex flex-col items-center gap-2">
            <EmptyDescription>未能从主进程获取环境列表，请重试加载。</EmptyDescription>
            <p
              role="alert"
              data-slot="stage-load-error"
              className="max-w-[460px] rounded-[var(--radius-md)] border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
            >
              {effectiveLoadError}
            </p>
          </div>
        ) : !current || running ? (
          <EmptyDescription>
            {!current
              ? '新建或从左侧选择一个隔离环境，页面会在这里显示。'
              : '新建标签页开始浏览，或在上方地址栏直接输入网址。'}
          </EmptyDescription>
        ) : (
          <div className="mt-1 flex flex-col items-center gap-2">
            {isDormant && <EmptyDescription>{HONEST_HIBERNATE_SUMMARY}</EmptyDescription>}
            {isError && current.error && (
              <p className="max-w-[460px] rounded-[var(--radius-md)] border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
                {current.error}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface-elevated px-2.5 py-0.5 text-muted-foreground">
                <span>网络出口</span>
                <span className="font-mono font-medium text-foreground">{redactProxyUrl(current.proxy) || '直连'}</span>
              </span>
              {current.startUrl && (
                <span className="inline-flex max-w-[420px] items-center gap-1.5 rounded-full border border-border bg-surface-elevated px-2.5 py-0.5 text-muted-foreground">
                  <span className="shrink-0">默认页</span>
                  <span className="truncate font-mono font-medium text-foreground">{current.startUrl}</span>
                </span>
              )}
            </div>
          </div>
        )}
      </EmptyHeader>
      {!current && effectiveLoadError ? (
        <div className="flex items-center gap-2">
          <Button data-slot="stage-retry-load-button" onClick={handleRetryLoad}>
            <Icon name="Refresh" />
            重试加载
          </Button>
          <Button
            variant="outline"
            data-slot="stage-create-env-button"
            onClick={() => void window.envApi.openOverlay({ kind: 'create-env' })}
          >
            <Icon name="Plus" />
            新建环境
          </Button>
        </div>
      ) : !current ? (
        <Button
          data-slot="stage-create-env-button"
          onClick={() => void window.envApi.openOverlay({ kind: 'create-env' })}
        >
          <Icon name="Plus" />
          新建环境
        </Button>
      ) : running ? (
        !locked && (
          <Button onClick={() => onTabCreate(current.id, activeSpaceId)}>
            <Icon name="Plus" />
            新建标签页
          </Button>
        )
      ) : (
        <div className="flex flex-col items-center gap-3">
          <div className="flex items-center gap-2">
            <Button data-slot="stage-start-button" disabled={isStarting} onClick={() => onStart(current.id)}>
              {isStarting ? <Spinner className="size-3.5" /> : <Icon name="Play" />}
              {isStarting
                ? `启动中…`
                : isDormant
                  ? `唤醒「${current.name}」`
                  : isError
                    ? `重试启动「${current.name}」`
                    : `启动「${current.name}」`}
            </Button>
            <Button
              variant="outline"
              data-slot="stage-edit-button"
              onClick={() => void window.envApi.openOverlay({ kind: 'edit-env', environment: current })}
            >
              <Icon name="Pencil" />
              编辑配置
            </Button>
            {onTogglePin && (
              <Button
                variant={isPinned ? 'secondary' : 'outline'}
                data-slot="stage-pin-button"
                aria-pressed={isPinned}
                title={isPinned ? '取消固定（允许自动休眠与 LRU 回收）' : '固定环境（免自动休眠与 LRU 回收）'}
                onClick={() => onTogglePin(current.id, !isPinned, current.name)}
              >
                <Icon name="Lock" />
                {isPinned ? '已固定（免自动休眠）' : '固定环境'}
              </Button>
            )}
          </div>
          {!isStarting && (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              按 <Kbd>Enter</Kbd> {isDormant ? '立即唤醒' : '立即启动'}
            </span>
          )}
        </div>
      )}
    </Empty>
  );
}

export function SimulatedViewportBackdrop({
  container,
  layout,
  roundedOuter = true,
  onReset,
}: {
  container: ViewportRect;
  layout: SimulatedPageLayout;
  roundedOuter?: boolean;
  onReset?: () => void;
}) {
  if (!layout.emulated || layout.preset === 'auto') return null;
  const spec = VIEWPORT_PRESET_SPECS[layout.preset];
  const relLeft = layout.bounds.x - container.x;
  const relTop = layout.bounds.y - container.y;
  const scalePct = Math.round(layout.scale * 100);
  const pillCenterX = relLeft + layout.bounds.width / 2;
  const pillTop = Math.max(8, relTop - 32);

  return (
    <div
      data-slot="viewport-canvas"
      style={{
        left: container.x,
        top: container.y,
        width: container.width,
        height: container.height,
      }}
      className={cn(
        'absolute overflow-hidden bg-surface-recessed select-none',
        'bg-[radial-gradient(color-mix(in_srgb,var(--border-heavy)_42%,transparent)_1px,transparent_1px)] [background-size:16px_16px]',
        roundedOuter && 'rounded-[var(--shell-stage-radius)]',
      )}
    >
      <div
        data-slot="viewport-pill"
        style={{ left: pillCenterX, top: pillTop }}
        className="absolute z-10 flex h-6 max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-1.5 rounded-full border border-border-strong bg-popover pr-1 pl-2.5 text-[length:var(--font-size-micro)] text-foreground"
      >
        <Icon name={spec.icon} className="size-3.5 shrink-0 text-[var(--theme-accent)]" />
        <span className="truncate font-medium">{spec.label}</span>
        <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
          {layout.logicalWidth} × {layout.logicalHeight}
        </span>
        {scalePct < 100 && (
          <span
            data-slot="viewport-scale"
            className="shrink-0 rounded-full bg-surface-fog px-1.5 py-px font-mono text-[10px] text-muted-foreground tabular-nums"
          >
            {scalePct}%
          </span>
        )}
        {onReset && (
          <button
            type="button"
            data-slot="viewport-reset"
            aria-label="还原自适应视口"
            title="还原自适应工作区"
            onClick={onReset}
            className="flex size-4 shrink-0 items-center justify-center rounded-full text-subtle-foreground transition-colors hover:bg-surface-hover hover:text-foreground outline-none focus-visible:border focus-visible:border-focus"
          >
            <Icon name="X" className="size-3" />
          </button>
        )}
      </div>
      <div
        aria-hidden
        data-slot="viewport-frame"
        style={{
          left: relLeft,
          top: relTop,
          width: layout.bounds.width,
          height: layout.bounds.height,
        }}
        className="pointer-events-none absolute rounded-[8px] bg-background ring-1 ring-border-heavy [box-shadow:var(--elevation-popover)]"
      />
    </div>
  );
}

/**
 * 链接悬停预览胶囊已提升至 `TooltipHost` 原生顶层窗口（`tooltip-root.tsx`）统一渲染并脱敏，
 * 避免被原生 `WebContentsView` 遮挡，此处保留空实现以免主窗 DOM 重复绘制。
 */
export function TargetUrlPreviewPill(_props: { url: string }) {
  return null;
}
