import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Kbd } from '@/components/ui/kbd';
import { useStandaloneThemeSync } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { elevatedTooltipSurfaceClass } from '@/theme/surface';
import { redactUrl } from '@shared/redact';
import type { OverlayTooltipRequest, TargetUrlPreviewState, TooltipLayerState, ViewportRect } from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

const GAP = 8;
const TARGET_URL_INSET = 6;

/**
 * 把主窗里的锚点矩形换算成浮层内部坐标（纯函数，便于单测）。
 *
 * tooltip 子窗与主窗内容区同尺寸同原点，所以主窗的 `getBoundingClientRect()`
 * 可以直接当 CSS 坐标用。
 */
export function tooltipPlacement({ anchor, side }: Pick<OverlayTooltipRequest, 'anchor' | 'side'>): CSSProperties {
  const centerX = anchor.x + anchor.width / 2;
  const centerY = anchor.y + anchor.height / 2;
  switch (side) {
    case 'right':
      return { left: anchor.x + anchor.width + GAP, top: centerY, transform: 'translateY(-50%)' };
    case 'left':
      return { left: anchor.x - GAP, top: centerY, transform: 'translate(-100%, -50%)' };
    case 'bottom':
      return { left: centerX, top: anchor.y + anchor.height + GAP, transform: 'translateX(-50%)' };
    default:
      return { left: centerX, top: anchor.y - GAP, transform: 'translate(-50%, -100%)' };
  }
}

/**
 * 将网页视口矩形换算为原生顶层左下角链接预览胶囊的坐标（纯函数，便于单测）。
 */
export function targetUrlPlacement(viewport: ViewportRect): CSSProperties {
  return {
    left: Math.max(0, Math.round(viewport.x + TARGET_URL_INSET)),
    top: Math.max(0, Math.round(viewport.y + viewport.height - TARGET_URL_INSET)),
    maxWidth: Math.max(120, Math.round(viewport.width * 0.65)),
    transform: 'translateY(-100%)',
  };
}

/**
 * 贴着窗口边缘时把浮层推回可视区（纯函数，便于单测）。
 *
 * 浮层窗口就是内容区大小，越界部分会被窗口裁掉。
 */
export function clampShift(
  rect: { left: number; top: number; right: number; bottom: number },
  width: number,
  height: number,
  margin = 4,
): { dx: number; dy: number } {
  return {
    dx: Math.min(0, width - margin - rect.right) + Math.max(0, margin - rect.left),
    dy: Math.min(0, height - margin - rect.bottom) + Math.max(0, margin - rect.top),
  };
}

/**
 * 规范化 `tooltip:state` 双槽载荷 `{ tooltip, targetUrl }`。
 */
export function normalizeTooltipLayerState(raw: TooltipLayerState | null | undefined): TooltipLayerState {
  if (!raw || typeof raw !== 'object') {
    return { tooltip: null, targetUrl: null };
  }
  const targetUrl =
    raw.targetUrl && typeof raw.targetUrl.url === 'string' && raw.targetUrl.url.trim() ? raw.targetUrl : null;
  return {
    tooltip: raw.tooltip ?? null,
    targetUrl,
  };
}

/** 原生 tooltip 与链接预览窗口的渲染入口：只画，不接事件（窗口整体 ignoreMouseEvents）。 */
export function NativeTooltip({
  request,
  targetUrl = null,
}: {
  request: OverlayTooltipRequest | null;
  targetUrl?: TargetUrlPreviewState | null;
}) {
  const boxRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el || !request) return;
    el.style.translate = '';
    const margin = 4;
    const rect = el.getBoundingClientRect();
    let adjustedSide = request.side;
    if (request.side === 'top' && rect.top < margin) {
      adjustedSide = 'bottom';
    } else if (request.side === 'bottom' && rect.bottom > window.innerHeight - margin) {
      adjustedSide = 'top';
    }
    if (adjustedSide !== request.side) {
      const flipped = tooltipPlacement({ anchor: request.anchor, side: adjustedSide });
      el.style.left = flipped.left !== undefined ? `${flipped.left}px` : '';
      el.style.top = flipped.top !== undefined ? `${flipped.top}px` : '';
      el.style.transform = flipped.transform ? String(flipped.transform) : '';
    }
    const { dx, dy } = clampShift(el.getBoundingClientRect(), window.innerWidth, window.innerHeight, margin);
    if (dx || dy) el.style.translate = `${dx}px ${dy}px`;
  }, [request]);

  const safeTargetUrl = targetUrl?.url ? redactUrl(targetUrl.url) : '';
  if (!request && !safeTargetUrl) return null;

  return (
    <div className="pointer-events-none fixed inset-0 overflow-hidden" aria-hidden>
      {request ? (
        <div
          ref={boxRef}
          data-slot="native-tooltip"
          style={tooltipPlacement(request)}
          className={cn(
            elevatedTooltipSurfaceClass,
            'absolute inline-flex w-max max-w-xs items-center gap-2 px-2.5 py-1.5 text-[12px] leading-[16px] font-normal text-tooltip-foreground select-none',
            request.description ? 'flex-col items-start gap-0.5' : null,
          )}
        >
          <span className="inline-flex items-center gap-2 font-medium">
            <span>{request.label}</span>
            {request.shortcut ? <Kbd>{request.shortcut}</Kbd> : null}
          </span>
          {request.description ? <span className="text-[11px] opacity-75">{request.description}</span> : null}
        </div>
      ) : null}
      {safeTargetUrl && targetUrl ? (
        <div
          data-slot="target-url-preview"
          style={targetUrlPlacement(targetUrl.viewport)}
          className={cn(
            elevatedTooltipSurfaceClass,
            'pointer-events-none absolute truncate rounded-[var(--radius-sm)] border border-border-heavy px-2 py-0.5 font-mono text-[length:var(--font-size-micro)] leading-4 text-tooltip-foreground select-none',
          )}
        >
          {safeTargetUrl}
        </div>
      ) : null}
    </div>
  );
}

export function TooltipRoot() {
  useStandaloneThemeSync();
  const [layerState, setLayerState] = useState<TooltipLayerState>({ tooltip: null, targetUrl: null });

  useEffect(() => {
    let alive = true;
    let pushed = false;
    const apply = (raw: TooltipLayerState | null) => {
      setLayerState(normalizeTooltipLayerState(raw));
    };
    void hostEnvApi
      .getTooltipState()
      .then((raw) => {
        if (!alive || pushed) return;
        apply(raw);
      })
      .catch((err) => {
        console.warn('[tooltip-root] getTooltipState failed:', err instanceof Error ? err.message : String(err));
      });
    const unsub = hostEnvApi.onTooltipState((raw) => {
      pushed = true;
      apply(raw);
    });
    return () => {
      alive = false;
      unsub();
    };
  }, []);

  return <NativeTooltip request={layerState.tooltip} targetUrl={layerState.targetUrl} />;
}
