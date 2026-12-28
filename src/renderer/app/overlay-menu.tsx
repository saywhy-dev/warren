import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { hostEnvApi } from '@/lib/host-bridge';
import { cn, isImeEvent } from '@/lib/utils';
import { elevatedMenuSurfaceClass, menuItemInteractiveClass } from '@/theme/surface';
import type { OverlayMenuRequest, OverlayMenuItem } from '@shared/types';

const VIEWPORT_PAD = 8;
const ANCHOR_GAP = 4;
const FALLBACK_WIDTH = 200;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** 把菜单贴在锚点旁，并钳制在视口内；下方/上方空间不足时自动翻面，剩余空间作为 max-height。 */
function positionOverlayMenu(menu: HTMLElement, request: OverlayMenuRequest): void {
  const rect = menu.getBoundingClientRect();
  const width = request.width ?? (rect.width > 0 ? rect.width : FALLBACK_WIDTH);
  const height = menu.scrollHeight;
  const align = request.align ?? 'start';
  const side = request.side ?? 'bottom';
  const { anchor } = request;

  const left = clamp(
    align === 'end' ? anchor.x + anchor.width - width : anchor.x,
    VIEWPORT_PAD,
    window.innerWidth - width - VIEWPORT_PAD,
  );

  const belowTop = anchor.y + anchor.height + ANCHOR_GAP;
  const aboveBottom = anchor.y - ANCHOR_GAP;
  const spaceBelow = window.innerHeight - belowTop - VIEWPORT_PAD;
  const spaceAbove = aboveBottom - VIEWPORT_PAD;
  const placeAbove =
    side === 'top' ? spaceAbove >= spaceBelow || height <= spaceAbove : height > spaceBelow && spaceAbove > spaceBelow;

  let top: number;
  let maxHeight: number;
  if (placeAbove) {
    maxHeight = Math.max(0, spaceAbove);
    top = aboveBottom - Math.min(height, maxHeight);
  } else {
    maxHeight = Math.max(0, spaceBelow);
    top = belowTop;
  }

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.style.maxHeight = `${Math.max(0, Math.floor(maxHeight))}px`;
  menu.dataset.positioned = 'true';
}

function nextEnabledId(enabledIds: ReadonlyArray<string>, activeId: string | null, direction: 1 | -1): string | null {
  if (enabledIds.length === 0) return null;
  const currentIndex = activeId ? enabledIds.indexOf(activeId) : -1;
  if (currentIndex < 0) return direction === 1 ? (enabledIds[0] ?? null) : (enabledIds[enabledIds.length - 1] ?? null);
  return enabledIds[(currentIndex + direction + enabledIds.length) % enabledIds.length] ?? null;
}

function MenuBadge({ item }: { item: OverlayMenuItem }) {
  if (!item.badge) return null;
  const danger = item.badge.tone === 'danger';
  return (
    <Badge
      variant={danger ? 'destructive' : 'secondary'}
      className="h-4 min-w-4 shrink-0 gap-1 px-1.5 text-[10px] tabular-nums"
    >
      {item.badge.dot ? <span aria-hidden="true" className="size-1.5 rounded-full bg-danger" /> : null}
      {item.badge.text}
    </Badge>
  );
}

/**
 * `OverlayHost` 顶层声明式菜单。
 *
 * 主窗 DOM 永远压在原生 `WebContentsView` 之下，侧栏 / 顶栏 / 检查器里的 DOM 菜单一旦越过
 * 面板边界就会被页面视图盖住。这里复用常驻顶层的 `overlay` 槽位：页面不隐藏、不闪，
 * 菜单通过 `overlay:resolve` 回传被选中的选项 id（取消回传 null）。
 */
export function OverlayMenuCard({ request }: { request: OverlayMenuRequest }) {
  const menuRef = useRef<HTMLDivElement>(null);
  const items = useMemo(() => request.groups.flatMap((group) => group.items), [request.groups]);
  const enabledIds = useMemo(() => items.filter((item) => !item.disabled).map((item) => item.id), [items]);
  const [activeId, setActiveId] = useState<string | null>(() => {
    const checked = items.find((item) => item.checked && !item.disabled);
    return checked?.id ?? enabledIds[0] ?? null;
  });

  const settle = useCallback((value: string | null) => {
    void hostEnvApi.resolveOverlay(value).catch((err) => {
      console.warn('[overlay-menu] resolveOverlay failed:', err instanceof Error ? err.message : String(err));
    });
  }, []);

  useLayoutEffect(() => {
    const place = () => {
      if (menuRef.current) positionOverlayMenu(menuRef.current, request);
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [request]);

  useEffect(() => {
    menuRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault();
        settle(null);
        return;
      }
      if (isImeEvent(event)) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveId((current) => nextEnabledId(enabledIds, current, event.key === 'ArrowDown' ? 1 : -1));
        return;
      }
      if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        setActiveId(event.key === 'Home' ? (enabledIds[0] ?? null) : (enabledIds[enabledIds.length - 1] ?? null));
        return;
      }
      if ((event.key === 'Enter' || event.key === ' ') && activeId) {
        event.preventDefault();
        settle(activeId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeId, enabledIds, settle]);

  return (
    <div data-slot="overlay-menu-root" className="fixed inset-0 z-50">
      <button
        type="button"
        aria-label="关闭菜单"
        tabIndex={-1}
        onClick={() => settle(null)}
        className="fixed inset-0 cursor-default"
      />
      <div
        ref={menuRef}
        role="menu"
        tabIndex={-1}
        data-slot="overlay-menu"
        style={request.width ? { width: `${request.width}px` } : undefined}
        className={cn(
          elevatedMenuSurfaceClass,
          'invisible fixed z-10 flex w-max max-w-[min(280px,calc(100vw-16px))] flex-col gap-0.5 overflow-y-auto rounded-[var(--radius-menu)] p-1.5 text-menu-foreground outline-none select-none data-[positioned=true]:visible',
        )}
      >
        {request.groups.map((group, groupIndex) => (
          <Fragment key={`group-${groupIndex}-${group.label ?? ''}`}>
            {groupIndex > 0 ? (
              <div data-slot="overlay-menu-separator" className="-mx-1.5 my-1.5 h-px bg-border" />
            ) : null}
            {group.label ? (
              <div
                data-slot="overlay-menu-label"
                className="px-[var(--control-pad-x-compact)] py-[var(--control-pad-y-compact)] text-xs text-muted-foreground"
              >
                {group.label}
              </div>
            ) : null}
            {group.items.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitemradio"
                aria-checked={Boolean(item.checked)}
                aria-disabled={item.disabled ? 'true' : undefined}
                disabled={item.disabled}
                data-slot="overlay-menu-item"
                data-menu-id={item.id}
                data-highlighted={activeId === item.id ? '' : undefined}
                onMouseEnter={() => {
                  if (!item.disabled) setActiveId(item.id);
                }}
                onClick={() => {
                  if (!item.disabled) settle(item.id);
                }}
                className={cn(
                  menuItemInteractiveClass,
                  'relative flex w-full cursor-pointer items-center gap-1.5 py-[var(--control-pad-y-compact)] pr-8 pl-[var(--control-pad-x-compact)] text-left text-sm leading-[18px]',
                )}
              >
                {item.plugin ? (
                  <PluginBrandGlyph pluginId={item.plugin.pluginId} icon={item.plugin.icon} size={15} />
                ) : null}
                <span className="min-w-0 flex-1 truncate" title={item.label}>
                  {item.label}
                </span>
                <MenuBadge item={item} />
                {item.checked ? (
                  <span className="pointer-events-none absolute right-2 flex items-center justify-center">
                    <Icon name="Check" className="size-3.5 text-accent-text" />
                  </span>
                ) : null}
              </button>
            ))}
          </Fragment>
        ))}
      </div>
    </div>
  );
}
