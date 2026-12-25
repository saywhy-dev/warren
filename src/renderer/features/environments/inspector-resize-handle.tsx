import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import { useCallback, useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';

export interface InspectorResizeHandleProps {
  controls: string;
  value: number;
  defaultValue: number;
  min: number;
  max: number | (() => number);
  onResize: (nextHeight: number) => void;
  onResizeEnd?: (nextHeight: number) => void;
  onReset?: () => void;
  className?: string;
}

const KEY_STEP = 16;
const KEY_STEP_LARGE = 40;

/**
 * 底部结构化检查器顶部的横向拖拽手柄：
 * - 位于原生 `WebContentsView` 下方的独立 DOM 槽位（不向上负偏移覆盖网页视图，确保拖拽热区 100% 可命中）；
 * - 居中呈现柔和胶囊提示，悬停 / 聚焦 / 拖拽时提亮；
 * - 支持指针拖拽改高、双击/Enter 复位默认高度（300px）、键盘 `ArrowUp`/`ArrowDown` 与 `Home`/`End` 微调。
 */
export function InspectorResizeHandle({
  controls,
  value,
  defaultValue,
  min,
  max,
  onResize,
  onResizeEnd,
  onReset,
  className,
}: InspectorResizeHandleProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const propsRef = useRef({ value, defaultValue, min, max, onResize, onResizeEnd, onReset });

  useEffect(() => {
    propsRef.current = { value, defaultValue, min, max, onResize, onResizeEnd, onReset };
  });

  const resolveMax = useCallback(() => {
    const current = propsRef.current;
    const raw = typeof current.max === 'function' ? current.max() : current.max;
    return Math.max(current.min, raw);
  }, []);

  const clampValue = useCallback(
    (next: number) => Math.round(Math.min(resolveMax(), Math.max(propsRef.current.min, next))),
    [resolveMax],
  );

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();

    dragCleanupRef.current?.();
    const startY = event.clientY;
    const startHeight = propsRef.current.value;
    let latestHeight = clampValue(startHeight);

    const captureTarget = event.currentTarget;
    const pointerId = event.pointerId;
    try {
      captureTarget.setPointerCapture?.(pointerId);
    } catch (err) {
      console.debug('[warren] setPointerCapture skipped', err);
    }

    const rootEl = rootRef.current;
    if (rootEl) rootEl.dataset.dragging = 'true';
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';

    const applyDelta = (clientY: number, commit: boolean) => {
      const delta = startY - clientY;
      const next = clampValue(startHeight + delta);
      latestHeight = next;
      propsRef.current.onResize(next);
      if (commit) propsRef.current.onResizeEnd?.(next);
    };

    const onMove = (moveEvent: PointerEvent) => {
      applyDelta(moveEvent.clientY, false);
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onCancel);
      try {
        if (captureTarget.hasPointerCapture?.(pointerId)) {
          captureTarget.releasePointerCapture?.(pointerId);
        }
      } catch (err) {
        console.debug('[warren] releasePointerCapture skipped', err);
      }
      if (rootEl) delete rootEl.dataset.dragging;
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      dragCleanupRef.current = null;
    };

    const onUp = (upEvent: PointerEvent) => {
      applyDelta(upEvent.clientY, true);
      cleanup();
    };

    const onCancel = () => {
      propsRef.current.onResizeEnd?.(latestHeight);
      cleanup();
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onCancel);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    let next: number | undefined;
    if (event.key === 'ArrowUp') next = clampValue(value + step);
    else if (event.key === 'ArrowDown') next = clampValue(value - step);
    else if (event.key === 'Home') next = resolveMax();
    else if (event.key === 'End') next = clampValue(min);
    else if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (onReset) {
        onReset();
      } else {
        const resetHeight = clampValue(defaultValue);
        onResize(resetHeight);
        onResizeEnd?.(resetHeight);
      }
      return;
    }

    if (next !== undefined) {
      event.preventDefault();
      event.stopPropagation();
      onResize(next);
      onResizeEnd?.(next);
    }
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (onReset) {
      onReset();
      return;
    }
    const resetHeight = clampValue(defaultValue);
    onResize(resetHeight);
    onResizeEnd?.(resetHeight);
  };

  const maxVal = typeof max === 'function' ? Math.max(min, max()) : Math.max(min, max);
  const clampedNow = Math.round(Math.min(maxVal, Math.max(min, value)));

  return (
    <div
      ref={rootRef}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- 可聚焦可拖拽底部检查器高度分割条需提供 role="separator" 与 aria-valuenow 语义，<hr> 无法作为交互容器
      role="separator"
      tabIndex={0}
      data-slot="inspector-resize-handle"
      aria-label="调整底部检查器高度"
      aria-controls={controls}
      aria-orientation="horizontal"
      aria-valuemin={min}
      aria-valuemax={maxVal}
      aria-valuenow={clampedNow}
      aria-valuetext={`${clampedNow}px`}
      title="拖拽调整高度，双击复位 300px"
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      onDoubleClick={handleDoubleClick}
      className={cn(
        'group flex h-2.5 w-full shrink-0 cursor-row-resize items-center justify-center bg-canvas outline-none select-none touch-none',
        'focus-visible:bg-surface-hover',
        className,
      )}
    >
      <span
        aria-hidden="true"
        data-slot="inspector-grab-pill"
        className={cn(
          'h-[3px] w-9 rounded-full bg-border-heavy transition-colors duration-150',
          'group-hover:bg-muted-foreground group-focus-visible:bg-focus group-data-[dragging=true]:bg-foreground',
        )}
      />
    </div>
  );
}
