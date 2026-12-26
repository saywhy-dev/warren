import { memo, type FocusEvent, type KeyboardEvent } from 'react';
import { Icon } from '@/components/icons';
import { EnvIdentityAvatar } from '@/components/identity-glyphs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { StatusDot } from '@/components/ui/status-dot';
import { formatLocalTime } from '@/lib/format';
import { HONEST_HIBERNATE_SUMMARY, ownerLabel, statusLabel } from '@/lib/labels';
import { cn } from '@/lib/utils';
import { redactProxyUrl } from '@shared/redact';
import type { Environment, EnvironmentThumbnailItem, PageKey } from '@shared/types';
import {
  absentLabel,
  envStatusTone,
  extractEnvShortBadge,
  formatSafeCardDisplay,
  getAttentionReasons,
  hasManagedControlSession,
  isAgentOperating,
  itemPageKeySig,
  middleEllipsis,
  resolveCardTarget,
  resolveControlPresentation,
  spaceDisplayName,
  splitNameTail,
  type CardTargetInfo,
  type ControlPresentation,
  type FleetFilter,
} from './fleet-wall-model';

function MiddleEllipsisName({ name, onClick, className }: { name: string; onClick: () => void; className?: string }) {
  const { head, tail } = splitNameTail(name);
  return (
    <button
      type="button"
      data-slot="fleet-card-name"
      title={name}
      data-middle-ellipsis={middleEllipsis(name)}
      onClick={onClick}
      className={cn(
        'flex min-w-0 flex-1 cursor-pointer items-baseline truncate text-left text-[13px] font-medium text-foreground outline-none hover:underline focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
        className,
      )}
    >
      <span className="min-w-0 truncate">{head}</span>
      {tail && <span className="shrink-0 whitespace-pre">{tail}</span>}
    </button>
  );
}

export interface FleetCardCallbacks {
  onPointerEnter: (envId: string) => void;
  onPointerLeave: (envId: string) => void;
  onFocusCapture: (envId: string) => void;
  onBlurCapture: (envId: string, event: FocusEvent<HTMLElement>) => void;
  onCardKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onOpenCardTarget: (env: Environment, target: CardTargetInfo) => void;
  onStart: (envId: string) => void;
  onHibernateClick: (env: Environment, triggerEl?: HTMLElement | null) => void;
  onTogglePin: (env: Environment, currentlyPinned: boolean) => void;
  onTakeover: (
    envId: string,
    tier: 'attention' | 'agent' | 'running',
    options?: { expectedKey?: Partial<PageKey> },
  ) => void;
  onRelease: (envId: string) => void;
  onApproveControl: (envId: string) => void;
  onRejectControl: (envId: string) => void;
  onEndSession: (envId: string) => void;
  onRetryCard: (env: Environment, target: CardTargetInfo) => void;
  onFilterAgent: () => void;
}

interface PreviewCardViewportProps {
  env: Environment;
  running: boolean;
  agentActive: boolean;
  humanTakenOver: boolean;
  hasSevereError: boolean;
  cardTarget: CardTargetInfo;
  control: ControlPresentation;
  thumb?: EnvironmentThumbnailItem;
  statusChipText: string;
  staleCount: number;
  capturedClock: string;
  onOpen: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

function PreviewCardViewport({
  env,
  running,
  agentActive,
  humanTakenOver,
  hasSevereError,
  cardTarget,
  control,
  thumb,
  statusChipText,
  staleCount,
  capturedClock,
  onOpen,
  onKeyDown,
}: PreviewCardViewportProps) {
  if (!running) {
    return (
      <button
        type="button"
        data-slot="fleet-card-preview"
        aria-label={`进入排障环境 ${env.name}`}
        onClick={onOpen}
        onKeyDown={onKeyDown}
        className={cn(
          'flex w-full cursor-pointer items-center justify-between gap-2 border-b px-3 py-2 text-left outline-none focus-visible:[box-shadow:inset_0_0_0_1px_var(--border-focus)]',
          hasSevereError ? 'border-danger/30 bg-danger-soft/50' : 'border-warning/30 bg-warning-soft/50',
        )}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
          <StatusDot tone={envStatusTone(env)} />
          <span>{statusLabel[env.status] ?? env.status}</span>
        </span>
        <span className="shrink-0 font-mono text-[length:var(--font-size-micro)] text-muted-foreground">
          {env.runtime?.since ? formatLocalTime(env.runtime.since) : formatLocalTime(env.updatedAt)}
        </span>
      </button>
    );
  }

  const showStaleBanner = Boolean(thumb?.stale && thumb?.dataUrl);
  const placeholderText =
    cardTarget.space === 'agent' && cardTarget.absentReason
      ? absentLabel(cardTarget.absentReason)
      : thumb?.error
        ? '暂未捕获到画面'
        : '等待实时画面…';
  const spaceToneClass =
    cardTarget.space === 'agent'
      ? agentActive
        ? 'border-accent-seed/40 bg-accent-soft/90 text-accent-text'
        : 'border-border bg-sheet/90 text-foreground'
      : humanTakenOver
        ? 'border-success/40 bg-success-soft/90 text-success-text'
        : 'border-border bg-sheet/90 text-foreground';
  const callerSuffix =
    cardTarget.space === 'agent' && agentActive
      ? ` · ${control.callerLabel || env.agentSession?.label || env.leaseLabel || ownerLabel.agent}`
      : '';

  return (
    <button
      type="button"
      data-slot="fleet-card-preview"
      aria-label={`进入环境 ${env.name}（${spaceDisplayName(cardTarget.space)}）`}
      onClick={onOpen}
      onKeyDown={onKeyDown}
      className="group relative aspect-[16/10] w-full cursor-pointer overflow-hidden border-b border-border bg-surface-recessed text-left outline-none focus-visible:[box-shadow:inset_0_0_0_1px_var(--border-focus)]"
    >
      {thumb?.dataUrl ? (
        <img
          src={thumb.dataUrl}
          alt={`${env.name} ${spaceDisplayName(cardTarget.space)}预览`}
          className="h-full w-full object-cover object-top"
        />
      ) : (
        <div
          data-slot={cardTarget.space === 'agent' && cardTarget.absentReason ? 'fleet-agent-empty' : undefined}
          className="flex h-full w-full flex-col items-center justify-center gap-2 px-3 text-center"
        >
          <EnvIdentityAvatar
            envId={env.id}
            name={env.name}
            status={env.status}
            hasError={Boolean(env.error)}
            size="md"
          />
          <span className="max-w-full text-xs leading-snug text-muted-foreground">{placeholderText}</span>
        </div>
      )}

      <Badge
        variant="outline"
        data-slot="fleet-control-state"
        data-control-state={control.state}
        className="pointer-events-none absolute top-2 left-2 h-auto max-w-[60%] gap-1.5 border-border bg-sheet/90 px-2 py-0.5 text-[length:var(--font-size-micro)] font-medium text-foreground backdrop-blur-sm"
      >
        <StatusDot tone={envStatusTone(env)} className={cn(control.state === 'acting' && 'animate-pulse')} />
        <span className="truncate">{statusChipText}</span>
      </Badge>

      <Badge
        variant="outline"
        data-slot="fleet-card-space"
        className={cn(
          'pointer-events-none absolute top-2 right-2 h-auto px-2 py-0.5 text-[length:var(--font-size-micro)] font-medium backdrop-blur-sm',
          spaceToneClass,
        )}
      >
        {spaceDisplayName(cardTarget.space)}
        {callerSuffix}
      </Badge>

      {showStaleBanner && (
        <div
          data-slot="fleet-card-stale"
          data-consecutive-failures={staleCount}
          className="pointer-events-none absolute right-2 bottom-2 left-2 truncate rounded-[var(--radius-sm)] border border-warning/40 bg-warning-soft/95 px-2 py-0.5 text-[length:var(--font-size-micro)] text-warning-text backdrop-blur-sm"
        >
          {staleCount >= 2
            ? `画面未更新 · 上次采集于 ${capturedClock || '--:--:--'}`
            : `画面可能过期 · ${capturedClock || '--:--:--'}`}
        </div>
      )}
    </button>
  );
}

interface PreviewCardFooterProps {
  env: Environment;
  tier: 'attention' | 'agent' | 'running';
  running: boolean;
  agentActive: boolean;
  managedSession: boolean;
  humanTakenOver: boolean;
  isPinned: boolean;
  cardTarget: CardTargetInfo;
  control: ControlPresentation;
  staleCount: number;
  takeoverExpectedKey?: Partial<PageKey>;
  callbacks: FleetCardCallbacks;
  onOpen: () => void;
}

function PreviewCardFooter({
  env,
  tier,
  running,
  agentActive,
  managedSession,
  humanTakenOver,
  isPinned,
  cardTarget,
  control,
  staleCount,
  takeoverExpectedKey,
  callbacks,
  onOpen,
}: PreviewCardFooterProps) {
  const showAgentTakeover = Boolean(
    running && agentActive && cardTarget.space === 'agent' && !cardTarget.absentReason && cardTarget.tab,
  );
  const showViewAgentShortcut = Boolean(running && agentActive && cardTarget.space === 'person');
  const startLabel = env.status === 'dormant' ? '唤醒' : env.status === 'error' ? '重试启动' : '启动';

  return (
    <div className="mt-auto flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
      <div className="flex flex-wrap items-center gap-1">
        {running ? (
          <>
            {control.state === 'awaiting-approval' && (
              <>
                <Button
                  size="xs"
                  variant="default"
                  data-slot="fleet-approve-control-button"
                  onClick={() => callbacks.onApproveControl(env.id)}
                >
                  <Icon name="Check" className="size-3" />
                  批准接管
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  data-slot="fleet-reject-control-button"
                  onClick={() => callbacks.onRejectControl(env.id)}
                >
                  <Icon name="X" className="size-3" />
                  拒绝
                </Button>
              </>
            )}
            {showAgentTakeover && (
              <Button
                size="xs"
                variant="secondary"
                data-slot="fleet-takeover-button"
                onClick={() =>
                  callbacks.onTakeover(
                    env.id,
                    tier,
                    takeoverExpectedKey ? { expectedKey: takeoverExpectedKey } : undefined,
                  )
                }
              >
                <Icon name="Grab" className="size-3" />
                {tier === 'attention' ? '查看并接管' : '由我接管'}
              </Button>
            )}
            {showViewAgentShortcut && (
              <Button size="xs" variant="outline" data-slot="fleet-view-agent-button" onClick={callbacks.onFilterAgent}>
                查看 Agent 页
              </Button>
            )}
            {managedSession && (
              <Button
                size="xs"
                variant="outline"
                data-slot="fleet-end-session-button"
                title="仅结束本次 Agent 托管会话，不切换当前浏览空间"
                onClick={() => callbacks.onEndSession(env.id)}
              >
                <Icon name="Stop" className="size-3" />
                仅结束托管
              </Button>
            )}
            {humanTakenOver && (
              <Button
                size="xs"
                variant="outline"
                data-slot="fleet-release-button"
                onClick={() => callbacks.onRelease(env.id)}
              >
                <Icon name="Release" className="size-3" />
                交还给 Agent
              </Button>
            )}
            {staleCount >= 2 && (
              <Button
                size="xs"
                variant="outline"
                data-slot="fleet-card-retry"
                onClick={() => callbacks.onRetryCard(env, cardTarget)}
              >
                重试
              </Button>
            )}
            <Button
              size="xs"
              variant="ghost"
              data-slot="fleet-hibernate-button"
              disabled={agentActive}
              title={agentActive ? '请先「仅结束托管」或「由我接管」后再休眠' : `休眠：${HONEST_HIBERNATE_SUMMARY}`}
              onClick={(event) => callbacks.onHibernateClick(env, event.currentTarget)}
            >
              休眠
            </Button>
          </>
        ) : (
          <Button size="xs" variant="outline" data-slot="fleet-start-button" onClick={() => callbacks.onStart(env.id)}>
            <Icon name="Play" className="size-3" />
            {startLabel}
          </Button>
        )}
        <Button
          size="xs"
          variant={isPinned ? 'secondary' : 'ghost'}
          data-slot="fleet-pin-button"
          aria-pressed={isPinned}
          title={isPinned ? '取消固定（允许自动休眠与 LRU 回收）' : '固定环境（免自动休眠与 LRU 回收）'}
          onClick={() => callbacks.onTogglePin(env, isPinned)}
        >
          <Icon name="Lock" className="size-3" />
          {isPinned ? '已固定' : '固定'}
        </Button>
      </div>
      <Button size="xs" variant="ghost" onClick={onOpen}>
        {!running && tier === 'attention' ? '进入排障' : '进入'}
      </Button>
    </div>
  );
}

export interface FleetPreviewCardProps {
  env: Environment;
  tier: 'attention' | 'agent' | 'running';
  filter: FleetFilter;
  isSelected: boolean;
  rawThumb?: EnvironmentThumbnailItem;
  callbacks: FleetCardCallbacks;
}

function derivePreviewCardState(
  env: Environment,
  tier: 'attention' | 'agent' | 'running',
  filter: FleetFilter,
  rawThumb?: EnvironmentThumbnailItem,
) {
  const running = env.status === 'running';
  const agentActive = isAgentOperating(env);
  const managedSession = hasManagedControlSession(env);
  const humanTakenOver = running && (env.owner === 'human' || env.controlSummary?.state === 'human-takeover');
  const cardTarget = resolveCardTarget(env, filter);
  const control = resolveControlPresentation(env);
  const attentionReasons = tier === 'attention' ? getAttentionReasons(env) : [];
  const hasSevereError =
    env.status === 'error' ||
    Boolean(env.error) ||
    env.runtime?.phase === 'failed' ||
    env.runtime?.failureStage === 'quota';
  const thumbSig = rawThumb ? itemPageKeySig(rawThumb) : '';
  const thumb =
    rawThumb && !cardTarget.absentReason && (!thumbSig || !cardTarget.keySig || thumbSig === cardTarget.keySig)
      ? rawThumb
      : undefined;
  const takeoverExpectedKey: Partial<PageKey> | undefined =
    thumb?.actualKey ??
    (cardTarget.tab
      ? {
          envId: env.id,
          spaceId: 'agent',
          tabId: cardTarget.tab.id,
          documentVersion: cardTarget.tab.documentVersion ?? 1,
        }
      : undefined);
  const showControlBadge = tier !== 'running' || control.state !== 'idle';
  return {
    running,
    agentActive,
    managedSession,
    humanTakenOver,
    cardTarget,
    control,
    attentionReasons,
    hasSevereError,
    thumb,
    isPinned: Boolean(env.isPinned),
    safeDisplay: formatSafeCardDisplay(cardTarget),
    safeProxy: redactProxyUrl(env.proxy) || '直连',
    staleCount: thumb?.consecutiveFailures ?? 0,
    capturedClock: thumb?.capturedAt ? formatLocalTime(thumb.capturedAt) : '',
    shortBadge: extractEnvShortBadge(env),
    showControlBadge,
    statusChipText: showControlBadge ? control.label : (statusLabel[env.status] ?? env.status),
    takeoverExpectedKey,
  };
}

export const FleetPreviewCard = memo(function FleetPreviewCard({
  env,
  tier,
  filter,
  isSelected,
  rawThumb,
  callbacks,
}: FleetPreviewCardProps) {
  const s = derivePreviewCardState(env, tier, filter, rawThumb);
  const handleOpen = () => callbacks.onOpenCardTarget(env, s.cardTarget);

  return (
    <article
      data-slot="fleet-card"
      data-env-id={env.id}
      data-tier={tier}
      data-density={tier === 'attention' ? 'attention' : 'preview'}
      data-target-space={s.cardTarget.space}
      data-target-tab-id={s.cardTarget.tab?.id ?? ''}
      data-control-state={s.control.state}
      data-selected={isSelected ? 'true' : undefined}
      onPointerEnter={() => callbacks.onPointerEnter(env.id)}
      onPointerLeave={() => callbacks.onPointerLeave(env.id)}
      onFocusCapture={() => callbacks.onFocusCapture(env.id)}
      onBlurCapture={(event) => callbacks.onBlurCapture(env.id, event)}
      className={cn(
        'flex min-w-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border bg-sheet',
        tier === 'attention'
          ? s.hasSevereError
            ? isSelected
              ? 'border-danger/70'
              : 'border-danger/45'
            : isSelected
              ? 'border-warning/70'
              : 'border-warning/45'
          : isSelected
            ? 'border-border-strong'
            : 'border-border',
      )}
    >
      <PreviewCardViewport
        env={env}
        running={s.running}
        agentActive={s.agentActive}
        humanTakenOver={s.humanTakenOver}
        hasSevereError={s.hasSevereError}
        cardTarget={s.cardTarget}
        control={s.control}
        thumb={s.thumb}
        statusChipText={s.statusChipText}
        staleCount={s.staleCount}
        capturedClock={s.capturedClock}
        onOpen={handleOpen}
        onKeyDown={callbacks.onCardKeyDown}
      />

      <div className="flex min-w-0 flex-1 flex-col gap-1.5 p-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Badge
            variant={tier === 'attention' ? (s.hasSevereError ? 'destructive' : 'warning') : 'secondary'}
            data-slot="fleet-card-short-id"
            className="h-[20px] shrink-0 px-1.5 font-mono text-[length:var(--font-size-micro)] tabular-nums"
          >
            {s.shortBadge}
          </Badge>
          <EnvIdentityAvatar
            envId={env.id}
            name={env.name}
            status={env.status}
            hasError={Boolean(env.error)}
            size="sm"
          />
          <MiddleEllipsisName name={env.name} onClick={handleOpen} />
          {s.isPinned && (
            <Badge
              variant="secondary"
              data-slot="fleet-card-pinned"
              className="shrink-0 gap-1 text-[length:var(--font-size-micro)]"
            >
              <Icon name="Lock" className="size-3" />
              已固定
            </Badge>
          )}
          <span
            data-slot="fleet-card-proxy"
            title={s.safeProxy}
            className="max-w-[36%] min-w-0 shrink truncate font-mono text-[length:var(--font-size-micro)] text-muted-foreground"
          >
            {s.safeProxy}
          </span>
        </div>

        {s.attentionReasons.length > 0 && (
          <div
            data-slot="fleet-attention-reason"
            className={cn(
              'flex items-start gap-1.5 rounded-[var(--radius-sm)] border px-2 py-1.5 text-xs leading-snug',
              s.hasSevereError
                ? 'border-danger/35 bg-danger-soft text-danger-text'
                : 'border-warning/35 bg-warning-soft text-warning-text',
            )}
          >
            <Icon name="AlertTriangle" className="mt-0.5 size-3.5 shrink-0" />
            <div className="min-w-0 flex-1 space-y-0.5">
              {s.attentionReasons.map((reason) => (
                <p key={reason} className="break-words">
                  {reason}
                </p>
              ))}
            </div>
          </div>
        )}

        {s.showControlBadge && tier !== 'attention' && s.control.detail && (
          <p
            data-slot="fleet-control-detail"
            className="min-w-0 truncate text-[11px] leading-4 text-muted-foreground"
            title={s.control.detail}
          >
            {s.control.detail}
          </p>
        )}

        <p
          data-slot="fleet-card-url"
          className="min-w-0 truncate font-mono text-[length:var(--font-size-micro)] text-subtle-foreground"
          title={s.safeDisplay.title}
        >
          {s.safeDisplay.text}
        </p>

        <PreviewCardFooter
          env={env}
          tier={tier}
          running={s.running}
          agentActive={s.agentActive}
          managedSession={s.managedSession}
          humanTakenOver={s.humanTakenOver}
          isPinned={s.isPinned}
          cardTarget={s.cardTarget}
          control={s.control}
          staleCount={s.staleCount}
          takeoverExpectedKey={s.takeoverExpectedKey}
          callbacks={callbacks}
          onOpen={handleOpen}
        />
      </div>
    </article>
  );
});

export interface FleetCompactRowProps {
  env: Environment;
  filter: FleetFilter;
  isSelected: boolean;
  callbacks: FleetCardCallbacks;
}

export const FleetCompactRow = memo(function FleetCompactRow({
  env,
  filter,
  isSelected,
  callbacks,
}: FleetCompactRowProps) {
  const cardTarget = resolveCardTarget(env, filter);
  const isPinned = Boolean(env.isPinned);
  const safeProxy = redactProxyUrl(env.proxy) || '直连';
  const safeDisplay = formatSafeCardDisplay(cardTarget);
  const shortBadge = extractEnvShortBadge(env);
  const dormant = env.status === 'dormant';
  const tabCount =
    env.spaces.length > 0 ? env.spaces.reduce((acc, space) => acc + space.tabs.length, 0) : (env.tabs?.length ?? 0);
  const handleOpen = () => callbacks.onOpenCardTarget(env, cardTarget);

  return (
    <article
      data-slot="fleet-card"
      data-env-id={env.id}
      data-tier="inactive"
      data-density="compact"
      data-target-space={cardTarget.space}
      data-target-tab-id={cardTarget.tab?.id ?? ''}
      data-selected={isSelected ? 'true' : undefined}
      onPointerEnter={() => callbacks.onPointerEnter(env.id)}
      onPointerLeave={() => callbacks.onPointerLeave(env.id)}
      onFocusCapture={() => callbacks.onFocusCapture(env.id)}
      onBlurCapture={(event) => callbacks.onBlurCapture(env.id, event)}
      className={cn(
        'flex min-h-[52px] min-w-0 flex-wrap items-center gap-2 rounded-[var(--radius-md)] border bg-sheet px-2.5 py-2 sm:flex-nowrap',
        isSelected ? 'border-border-strong' : 'border-border',
      )}
    >
      <button
        type="button"
        data-slot="fleet-card-preview"
        aria-label={`进入环境 ${env.name}（${statusLabel[env.status] ?? env.status}）`}
        onClick={handleOpen}
        onKeyDown={callbacks.onCardKeyDown}
        className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--control-radius)] outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]"
      >
        <EnvIdentityAvatar envId={env.id} name={env.name} status={env.status} hasError={Boolean(env.error)} size="sm" />
        <Badge
          variant="secondary"
          data-slot="fleet-card-short-id"
          className="h-[20px] shrink-0 px-1.5 font-mono text-[length:var(--font-size-micro)] tabular-nums"
        >
          {shortBadge}
        </Badge>
      </button>

      <MiddleEllipsisName name={env.name} onClick={handleOpen} />

      <Badge
        variant="outline"
        title={dormant ? HONEST_HIBERNATE_SUMMARY : undefined}
        className="h-auto shrink-0 gap-1.5 border-border bg-surface-recessed px-2 py-0.5 text-[length:var(--font-size-micro)] font-medium text-muted-foreground"
      >
        <StatusDot tone={envStatusTone(env)} />
        <span>
          {statusLabel[env.status] ?? env.status}
          {dormant && tabCount > 0 ? ` · ${tabCount} 页` : ''}
        </span>
      </Badge>

      {isPinned && (
        <Badge
          variant="secondary"
          data-slot="fleet-card-pinned"
          className="shrink-0 gap-1 text-[length:var(--font-size-micro)]"
        >
          <Icon name="Lock" className="size-3" />
          已固定
        </Badge>
      )}

      <span
        data-slot="fleet-card-proxy"
        title={safeProxy}
        className="max-w-[140px] min-w-0 shrink truncate font-mono text-[length:var(--font-size-micro)] text-muted-foreground"
      >
        {safeProxy}
      </span>

      <span
        data-slot="fleet-card-url"
        title={safeDisplay.title}
        className="hidden max-w-[180px] min-w-0 shrink truncate font-mono text-[length:var(--font-size-micro)] text-subtle-foreground lg:inline"
      >
        {safeDisplay.text}
      </span>

      <div className="ml-auto flex shrink-0 items-center gap-1">
        <Button size="xs" variant="outline" data-slot="fleet-start-button" onClick={() => callbacks.onStart(env.id)}>
          <Icon name="Play" className="size-3" />
          {dormant ? '唤醒' : '启动'}
        </Button>
        <Button
          size="xs"
          variant={isPinned ? 'secondary' : 'ghost'}
          data-slot="fleet-pin-button"
          aria-pressed={isPinned}
          title={isPinned ? '取消固定（允许自动休眠与 LRU 回收）' : '固定环境（免自动休眠与 LRU 回收）'}
          onClick={() => callbacks.onTogglePin(env, isPinned)}
        >
          <Icon name="Lock" className="size-3" />
          {isPinned ? '已固定' : '固定'}
        </Button>
        <Button size="xs" variant="ghost" onClick={handleOpen}>
          进入
        </Button>
      </div>
    </article>
  );
});
