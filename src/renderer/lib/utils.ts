import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * 判断键盘事件是否处于中文/日文/韩文等输入法（IME）组合态，防止回车/Esc 误触提交或关闭。
 * React SyntheticEvent 的 `isComposing` 挂在 `nativeEvent` 上，原生 DOM 事件则直接挂在事件对象上。
 */
export function isImeEvent(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const ev = e as {
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
    isComposing?: boolean;
    keyCode?: number;
    key?: string;
  };
  return Boolean(
    ev.nativeEvent?.isComposing ||
      ev.isComposing ||
      ev.keyCode === 229 ||
      ev.nativeEvent?.keyCode === 229 ||
      ev.key === 'Process',
  );
}

/**
 * 将文本写入系统剪贴板；捕获权限或上下文异常并返回是否成功，避免未处理的 Promise 拒绝。
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (err) {
    console.warn('[warren] clipboard write failed:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

export interface PointerDragEventLike {
  pointerId: number;
  currentTarget: EventTarget | null;
  target: EventTarget | null;
}

export interface PointerDragHandlers {
  /** 可选自定义指针捕获节点（默认取 event.currentTarget，回退 event.target）。 */
  captureTarget?: Element | null;
  onMove: (event: PointerEvent) => void;
  onEnd?: (event: PointerEvent | null, cancelled: boolean) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  /** 窗口失焦时是否视为取消拖拽（默认 true）。 */
  cancelOnBlur?: boolean;
}

/**
 * 命令式指针拖拽捕获助手：
 * 统一封装 `setPointerCapture` / `releasePointerCapture` 与 `pointermove`/`pointerup`/`pointercancel`/`blur` 清理，
 * 返回幂等停止函数，便于在 Escape 取消或组件卸载时彻底释放捕获与监听。
 */
export function capturePointerDrag(event: PointerDragEventLike, handlers: PointerDragHandlers): () => void {
  const captureEl =
    handlers.captureTarget ??
    (event.currentTarget instanceof Element
      ? event.currentTarget
      : event.target instanceof Element
        ? event.target
        : null);
  const pointerId = event.pointerId;
  const hasPointerId = typeof pointerId === 'number' && Number.isFinite(pointerId);

  if (captureEl && hasPointerId) {
    try {
      captureEl.setPointerCapture?.(pointerId);
    } catch (err) {
      console.debug('[warren] setPointerCapture skipped:', err);
    }
  }

  let active = true;
  const matchesPointer = (ev: PointerEvent) =>
    !hasPointerId || typeof ev.pointerId !== 'number' || ev.pointerId === pointerId;

  const cleanup = () => {
    if (!active) return;
    active = false;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    if (handlers.cancelOnBlur !== false) window.removeEventListener('blur', onBlur);
    if (handlers.onKeyDown) window.removeEventListener('keydown', onKeyDown);
    captureEl?.removeEventListener?.('lostpointercapture', onLostCapture);
    if (captureEl && hasPointerId) {
      try {
        const shouldRelease =
          typeof captureEl.hasPointerCapture === 'function' ? captureEl.hasPointerCapture(pointerId) : true;
        if (shouldRelease) {
          captureEl.releasePointerCapture?.(pointerId);
        }
      } catch (err) {
        console.debug('[warren] releasePointerCapture skipped:', err);
      }
    }
  };

  const onMove = (moveEvent: PointerEvent) => {
    if (!active || !matchesPointer(moveEvent)) return;
    handlers.onMove(moveEvent);
  };

  const onUp = (upEvent: PointerEvent) => {
    if (!active || !matchesPointer(upEvent)) return;
    cleanup();
    handlers.onEnd?.(upEvent, false);
  };

  const onCancel = (cancelEvent: PointerEvent) => {
    if (!active || !matchesPointer(cancelEvent)) return;
    cleanup();
    handlers.onEnd?.(cancelEvent, true);
  };

  const onLostCapture = (lostEvent: Event) => {
    if (!active) return;
    if (
      hasPointerId &&
      'pointerId' in lostEvent &&
      typeof (lostEvent as PointerEvent).pointerId === 'number' &&
      (lostEvent as PointerEvent).pointerId !== pointerId
    ) {
      return;
    }
    cleanup();
    handlers.onEnd?.(null, true);
  };

  const onBlur = () => {
    if (!active) return;
    cleanup();
    handlers.onEnd?.(null, true);
  };

  const onKeyDown = (keyEvent: KeyboardEvent) => {
    if (!active) return;
    handlers.onKeyDown?.(keyEvent);
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  if (handlers.cancelOnBlur !== false) window.addEventListener('blur', onBlur);
  if (handlers.onKeyDown) window.addEventListener('keydown', onKeyDown);
  captureEl?.addEventListener?.('lostpointercapture', onLostCapture);

  return cleanup;
}
