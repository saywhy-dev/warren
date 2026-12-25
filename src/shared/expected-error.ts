/**
 * 预期内清理错误统一白名单核验工具（src/ 域）。
 *
 * 仅静默放行严格匹配 `reason` 白名单的清理异常；
 * 传入 `TypeError`、`ReferenceError`、`EACCES` 等非预期错误时，
 * 调用 `options?.onUnexpected?.(err)` 或 `console.warn(...)`，绝不无条件吞错。
 */

export type ExpectedCleanupReason =
  | 'already-destroyed'
  | 'already-closed'
  | 'enoent'
  | 'esrch'
  | 'cdp-node-gone'
  | 'sqlite-no-active-tx'
  | 'stream-aborted';

export interface IgnoreExpectedCleanupOptions {
  context?: string;
  onUnexpected?: (err: unknown, reason: ExpectedCleanupReason) => void;
}

export const EXPECTED_CLEANUP_REASONS: readonly ExpectedCleanupReason[] = Object.freeze([
  'already-destroyed',
  'already-closed',
  'enoent',
  'esrch',
  'cdp-node-gone',
  'sqlite-no-active-tx',
  'stream-aborted',
]);

function readErrorMeta(err: unknown): { code: string; message: string; name: string } {
  if (!err || typeof err !== 'object') {
    return { code: '', message: String(err ?? ''), name: '' };
  }
  const obj = err as { code?: unknown; message?: unknown; name?: unknown };
  return {
    code: typeof obj.code === 'string' ? obj.code : '',
    message: typeof obj.message === 'string' ? obj.message : '',
    name: typeof obj.name === 'string' ? obj.name : '',
  };
}

function isProgrammingError(name: string): boolean {
  return name === 'TypeError' || name === 'ReferenceError' || name === 'SyntaxError' || name === 'RangeError';
}

function isInvalidStreamControllerState(code: string, message: string): boolean {
  return code === 'ERR_INVALID_STATE' && /controller is already closed|cannot (?:close|error|enqueue)/i.test(message);
}

export function isExpectedCleanupError(err: unknown, reason: ExpectedCleanupReason): boolean {
  const { code, message, name } = readErrorMeta(err);
  // Node 24 Web Streams 在已关闭/已取消后调 controller.close()/error() 会抛 TypeError [ERR_INVALID_STATE]
  if ((reason === 'already-closed' || reason === 'stream-aborted') && isInvalidStreamControllerState(code, message)) {
    return true;
  }
  if (isProgrammingError(name)) return false;

  switch (reason) {
    case 'already-destroyed':
      return /object has been destroyed|render frame was disposed|webcontents.*destroyed|browserwindow.*destroyed|frame.*destroyed|target has been destroyed|view has been destroyed|frame has been detached|target closed|session with given id not found|debugger is not attached/i.test(
        message,
      );
    case 'already-closed':
      return (
        code === 'ERR_SOCKET_CLOSED' ||
        code === 'ERR_STREAM_DESTROYED' ||
        code === 'ERR_IPC_CHANNEL_CLOSED' ||
        code === 'EBADF' ||
        /already closed|database is not open|database has been closed|target closed|session closed|connection closed|channel closed|browser has been closed|session with given id not found|frame has been detached|object has been destroyed|render frame was disposed|(?:target|debugger|session|ipc|channel|socket)\s+(?:is\s+)?not attached/i.test(
          message,
        )
      );
    case 'enoent':
      return code === 'ENOENT';
    case 'esrch':
      return code === 'ESRCH';
    case 'cdp-node-gone':
      return /no node with given id|could not find node|cannot find context|execution context was destroyed|node is detached|object reference chain is too long|inspected target navigated or closed|could not compute box model|node does not have a layout object|no frame with given id|frame with the given id does not exist|frame has been detached|session with given id not found|debugger is not attached|target closed|object has been destroyed|render frame was disposed/i.test(
        message,
      );
    case 'sqlite-no-active-tx':
      return /cannot rollback - no transaction is active|no transaction is active/i.test(message);
    case 'stream-aborted':
      return (
        code === 'ECONNRESET' ||
        code === 'EPIPE' ||
        code === 'ERR_STREAM_PREMATURE_CLOSE' ||
        code === 'ABORT_ERR' ||
        code === 'PLUGIN_CALL_CANCELLED' ||
        name === 'AbortError' ||
        /(?:stream|response|socket|pipe|fetch|channel)\s+(?:was\s+|has\s+been\s+)?aborted|stream.*closed|premature close|socket hang up/i.test(
          message,
        )
      );
    default:
      return false;
  }
}

export function ignoreExpectedCleanupError(
  err: unknown,
  reason: ExpectedCleanupReason,
  options?: IgnoreExpectedCleanupOptions,
): boolean {
  if (isExpectedCleanupError(err, reason)) {
    return true;
  }
  if (options?.onUnexpected) {
    options.onUnexpected(err, reason);
  } else {
    const label = options?.context ? ` (${options.context})` : '';
    console.warn(`[expected-error] 非预期清理错误 reason=${reason}${label}:`, err);
  }
  return false;
}
