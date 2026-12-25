import type { KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from 'react';
import { useLayoutEffect, useRef } from 'react';

import { Icon } from '@/components/icons';
import { IconButton } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  controlRingFocusClass,
  surfaceTabChipActiveClass,
  surfaceTabChipClass,
  surfaceTabChipIconOnlyClass,
  surfaceTabStripClass,
} from '@/theme/surface';

const SURFACE_TAB_ACTION_SELECTOR = '[data-surface-tab-action]';

function isSurfaceTabActionTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(SURFACE_TAB_ACTION_SELECTOR) !== null;
}

export type SurfaceTabProps = Readonly<{
  label: string;
  active?: boolean;
  /**
   * `chip`：默认扁平标签芯片（右侧检视器 / 面板子标签）；
   * `chrome`：OpenBot 风格 28px 居中全圆角顶栏标签，激活态透明叠在 `<TabShape />` 之上融进主画布卡片。
   */
  variant?: 'chip' | 'chrome';
  icon?: ReactNode;
  iconAction?: ReactNode;
  /** 标题右侧的附加轻量动作槽位（如音频/静音开关），避免顶替左侧图标导致布局跳动。 */
  trailingAction?: ReactNode;
  iconOnly?: boolean;
  title?: string;
  closeLabel?: string;
  isPreview?: boolean;
  onSelect?: () => void;
  onClose?: () => void;
  onPin?: () => void;
  onPrewarm?: () => void;
  className?: string;
  labelClassName?: string;
}>;

function ChromeTabContent({
  label,
  active,
  hasIcon,
  icon,
  iconAction,
  trailingAction,
  iconOnly,
  canClose,
  closeLabel,
  isPreview,
  labelClassName,
  tabTriggerProps,
  onClose,
}: {
  label: string;
  active: boolean;
  hasIcon: boolean;
  icon?: ReactNode;
  iconAction?: ReactNode;
  trailingAction?: ReactNode;
  iconOnly: boolean;
  canClose: boolean;
  closeLabel?: string;
  isPreview: boolean;
  labelClassName?: string;
  tabTriggerProps: Record<string, unknown>;
  onClose?: () => void;
}) {
  return (
    <>
      <div
        {...tabTriggerProps}
        className={cn(
          controlRingFocusClass,
          'flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-[var(--radius-sm)]',
        )}
      >
        {hasIcon && (
          <span
            data-surface-tab-icon=""
            className={cn(
              'flex size-4 shrink-0 items-center justify-center transition-opacity duration-[var(--duration-fast)] [&_svg]:size-3.5',
              active ? 'opacity-100' : 'opacity-80 group-hover/surface-tab:opacity-100',
            )}
            aria-hidden
          >
            {icon}
          </span>
        )}
        {iconOnly ? (
          <span className="sr-only">{label}</span>
        ) : (
          <ChromeTabLabel label={label} isPreview={isPreview} className={labelClassName} />
        )}
      </div>
      {iconAction}
      {(trailingAction || canClose) && (
        <span className="flex shrink-0 items-center">
          {trailingAction}
          {canClose && (
            <ChromeTabCloseSlot
              label={closeLabel ?? label}
              alwaysVisible={active}
              onClick={(event) => {
                event.stopPropagation();
                onClose?.();
              }}
            />
          )}
        </span>
      )}
    </>
  );
}

function ChipTabContent({
  label,
  hasIcon,
  icon,
  iconAction,
  trailingAction,
  iconOnly,
  canClose,
  closeLabel,
  isPreview,
  labelClassName,
  tabTriggerProps,
  onClose,
}: {
  label: string;
  hasIcon: boolean;
  icon?: ReactNode;
  iconAction?: ReactNode;
  trailingAction?: ReactNode;
  iconOnly: boolean;
  canClose: boolean;
  closeLabel?: string;
  isPreview: boolean;
  labelClassName?: string;
  tabTriggerProps: Record<string, unknown>;
  onClose?: () => void;
}) {
  return (
    <>
      {canClose && hasIcon ? (
        <SurfaceTabAction
          label={closeLabel ?? label}
          onClick={(event) => {
            event.stopPropagation();
            onClose?.();
          }}
        >
          <span className="flex items-center justify-center transition-opacity group-hover/surface-tab:opacity-0 group-focus-within/surface-tab:opacity-0">
            {icon}
          </span>
          <Icon
            name="X"
            className="absolute size-3.5 shrink-0 opacity-0 transition-opacity group-hover/surface-tab:opacity-100 group-focus-within/surface-tab:opacity-100"
          />
        </SurfaceTabAction>
      ) : hasIcon ? (
        <span className="flex size-3.5 shrink-0 items-center justify-center [&_svg]:size-3.5" aria-hidden>
          {icon}
        </span>
      ) : null}
      {iconAction}
      <div
        {...tabTriggerProps}
        className={cn(
          controlRingFocusClass,
          'flex min-w-0 flex-1 items-center rounded-[var(--radius-sm)] text-left',
          isPreview && 'italic',
          labelClassName,
        )}
      >
        {iconOnly ? <span className="sr-only">{label}</span> : <span className="truncate">{label}</span>}
      </div>
      {trailingAction}
      {canClose && !hasIcon && (
        <SurfaceTabAction
          label={closeLabel ?? label}
          onClick={(event) => {
            event.stopPropagation();
            onClose?.();
          }}
        >
          <Icon name="X" className="size-3.5" />
        </SurfaceTabAction>
      )}
    </>
  );
}

function resolveTabPaddingClass(iconOnly: boolean, isChrome: boolean, canClose: boolean, hasIcon: boolean, active: boolean): string {
  if (iconOnly) return surfaceTabChipIconOnlyClass;
  if (isChrome) {
    if (!canClose) return 'px-2.5';
    return active ? 'pl-2.5 pr-1.5' : 'pl-2.5 pr-2.5 hover:pr-1.5 focus-within:pr-1.5';
  }
  if (!canClose) return 'px-2.5';
  return hasIcon ? 'gap-1.5 pl-2 pr-2.5' : 'gap-1.5 pl-2.5 pr-1.5';
}

export function SurfaceTab({
  label,
  active = false,
  variant = 'chip',
  icon,
  iconAction,
  trailingAction,
  iconOnly = false,
  title,
  closeLabel,
  isPreview = false,
  onSelect,
  onClose,
  onPin,
  onPrewarm,
  className,
  labelClassName,
}: SurfaceTabProps) {
  const selectedOnPointerDownRef = useRef(false);
  const hasIcon = icon !== undefined && icon !== null;
  const canClose = onClose !== undefined;
  const isChrome = variant === 'chrome';

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!onSelect || isSurfaceTabActionTarget(event.target) || (event.pointerType === 'mouse' && event.button !== 0)) {
      selectedOnPointerDownRef.current = false;
      return;
    }
    // chrome 标签需要让父级标签条接管指针拖拽排序，不能阻断 pointerdown 冒泡
    if (!isChrome) event.stopPropagation();
    selectedOnPointerDownRef.current = true;
    onSelect();
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (selectedOnPointerDownRef.current) {
      selectedOnPointerDownRef.current = false;
      event.stopPropagation();
      return;
    }
    if (!onSelect || isSurfaceTabActionTarget(event.target)) return;
    event.stopPropagation();
    onSelect();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isSurfaceTabActionTarget(event.target) || !onSelect) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    onSelect();
  };

  const tabTriggerProps = {
    role: 'tab' as const,
    tabIndex: onSelect ? (active ? 0 : -1) : undefined,
    'aria-selected': onSelect ? active : undefined,
    'aria-label': iconOnly ? label : undefined,
  };

  return (
    <div
      role="presentation"
      title={title ?? label}
      data-slot="surface-tab"
      data-variant={variant}
      data-state={active ? 'active' : 'idle'}
      data-preview={isPreview ? 'true' : undefined}
      className={cn(
        'group/surface-tab relative z-[1]',
        isChrome
          ? cn(
              'inline-flex h-[var(--chrome-tab-height,var(--control-height-compact))] min-w-0 items-center gap-1.5 overflow-hidden rounded-[var(--radius-md)] border border-transparent text-[12px] font-medium transition-colors duration-[var(--duration-fast)] select-none',
              active
                ? 'bg-transparent text-foreground'
                : onSelect
                  ? 'warren-chrome-tab-idle text-muted-foreground'
                  : 'text-muted-foreground',
            )
          : cn(surfaceTabChipClass, active && surfaceTabChipActiveClass),
        resolveTabPaddingClass(iconOnly, isChrome, canClose, hasIcon, active),
        onSelect ? 'cursor-pointer' : isChrome && 'cursor-default',
        className,
      )}
      onPointerEnter={onPrewarm}
      onFocus={onPrewarm}
      onPointerDown={handlePointerDown}
      onClick={handleClick}
      onAuxClick={(event) => {
        if (event.button !== 1 || !canClose || isSurfaceTabActionTarget(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onDoubleClick={(event) => {
        if (!onPin || isSurfaceTabActionTarget(event.target)) return;
        event.stopPropagation();
        onPin();
      }}
      onKeyDown={handleKeyDown}
    >
      {isChrome ? (
        <ChromeTabContent
          label={label}
          active={active}
          hasIcon={hasIcon}
          icon={icon}
          iconAction={iconAction}
          trailingAction={trailingAction}
          iconOnly={iconOnly}
          canClose={canClose}
          closeLabel={closeLabel}
          isPreview={isPreview}
          labelClassName={labelClassName}
          tabTriggerProps={tabTriggerProps}
          onClose={onClose}
        />
      ) : (
        <ChipTabContent
          label={label}
          hasIcon={hasIcon}
          icon={icon}
          iconAction={iconAction}
          trailingAction={trailingAction}
          iconOnly={iconOnly}
          canClose={canClose}
          closeLabel={closeLabel}
          isPreview={isPreview}
          labelClassName={labelClassName}
          tabTriggerProps={tabTriggerProps}
          onClose={onClose}
        />
      )}
    </div>
  );
}

/** 顶栏标签标题：仅当文本真正超出可用宽度时开启右侧渐隐蒙层，短标题保持末尾字符 100% 锐利。 */
function ChromeTabLabel({
  label,
  isPreview,
  className,
}: {
  label: string;
  isPreview?: boolean;
  className?: string;
}) {
  const labelRef = useRef<HTMLSpanElement | null>(null);

  useLayoutEffect(() => {
    const el = labelRef.current;
    if (!el) return;
    let disposed = false;
    const sync = () => {
      if (disposed) return;
      const overflowing = el.scrollWidth > el.clientWidth + 1;
      el.dataset.overflow = overflowing ? 'true' : 'false';
    };
    sync();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    observer?.observe(el);
    void document.fonts?.ready?.then(sync);
    return () => {
      disposed = true;
      observer?.disconnect();
    };
  }, [label]);

  return (
    <span
      ref={labelRef}
      data-slot="chrome-tab-label"
      data-overflow="false"
      className={cn(
        'warren-chrome-tab-label block min-w-0 flex-1 overflow-hidden whitespace-nowrap text-left [text-overflow:clip]',
        isPreview && 'italic',
        className,
      )}
    >
      {label}
    </span>
  );
}

/** 浏览器顶栏右侧 18px 圆形关闭按钮：激活标签常显、非激活标签静息收起让位给标题，悬停/聚焦时于右侧展开。 */
function ChromeTabCloseSlot({
  label,
  alwaysVisible,
  onClick,
}: {
  label: string;
  alwaysVisible: boolean;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-surface-tab-action=""
      data-surface-tab-close=""
      className={cn(
        controlRingFocusClass,
        'relative grid h-[18px] shrink-0 cursor-pointer place-items-center overflow-hidden rounded-full border-0 bg-transparent p-0 text-muted-foreground transition-[opacity,background-color,color] duration-[var(--duration-fast)] hover:bg-surface-active hover:text-foreground hover:opacity-100 active:scale-95',
        alwaysVisible
          ? 'ml-1 w-[18px] opacity-70'
          : 'ml-0 w-0 opacity-0 pointer-events-none group-hover/surface-tab:ml-1 group-hover/surface-tab:w-[18px] group-hover/surface-tab:opacity-75 group-hover/surface-tab:pointer-events-auto group-focus-within/surface-tab:ml-1 group-focus-within/surface-tab:w-[18px] group-focus-within/surface-tab:opacity-75 group-focus-within/surface-tab:pointer-events-auto',
      )}
      onClick={onClick}
    >
      <Icon name="X" data-surface-tab-close-glyph="" className="size-3 shrink-0" />
    </button>
  );
}

export type SurfaceTabActionProps = Readonly<{
  label: string;
  children: ReactNode;
  className?: string;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
}>;

export function SurfaceTabAction({ label, children, className, onClick }: SurfaceTabActionProps) {
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      title={label}
      data-surface-tab-action=""
      className={cn(
        controlRingFocusClass,
        'relative text-muted-foreground group-hover/surface-tab:bg-surface-hover group-focus-within/surface-tab:bg-surface-hover hover:bg-surface-active hover:text-foreground',
        className,
      )}
      onClick={onClick}
    >
      {children}
    </IconButton>
  );
}

export type SurfaceTabStripProps = Readonly<{
  children: ReactNode;
  className?: string;
  'aria-label'?: string;
  onPointerLeave?: () => void;
}>;

function moveTabFocus(event: KeyboardEvent<HTMLDivElement>): void {
  if (isSurfaceTabActionTarget(event.target)) return;
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
  if (tabs.length === 0) return;
  const currentIdx = tabs.findIndex((el) => el === event.target || el.contains(event.target as Node));
  if (currentIdx === -1) return;
  const nextIdx =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? tabs.length - 1
        : event.key === 'ArrowRight'
          ? (currentIdx + 1) % tabs.length
          : (currentIdx - 1 + tabs.length) % tabs.length;
  event.preventDefault();
  tabs[nextIdx]?.focus();
}

export function SurfaceTabStrip({
  children,
  className,
  'aria-label': ariaLabel,
  onPointerLeave,
}: SurfaceTabStripProps) {
  return (
    <div
      role="tablist"
      tabIndex={-1}
      aria-label={ariaLabel}
      data-slot="surface-tab-strip"
      className={cn(surfaceTabStripClass, className)}
      onPointerLeave={onPointerLeave}
      onKeyDown={moveTabFocus}
    >
      {children}
    </div>
  );
}
