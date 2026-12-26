/**
 * 页面级共享上下文：拆开的模块（snapshot / waits / actions / escape / keymouse / ops）
 * 都只依赖这个接口，不依赖 controller 类本身，避免模块之间互相 import。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { WebContents } from 'electron';
import type { RefTable } from './refs.ts';
import type { ActionReceipt, ActionSideEffects, PageEvent, RefHealNotice, TargetInput } from '../../shared/types.ts';

export interface CallCancellationContext {
  signal?: AbortSignal;
  deadlineAt?: number;
}

const callSignalStorage = new AsyncLocalStorage<CallCancellationContext>();

export function runWithCallSignal<T>(ctx: CallCancellationContext, fn: () => T): T {
  return callSignalStorage.run(ctx, fn);
}

export function activeCallSignal(): AbortSignal | undefined {
  return callSignalStorage.getStore()?.signal;
}

export function activeCallDeadlineAt(): number | undefined {
  return callSignalStorage.getStore()?.deadlineAt;
}

export function cancelledError(): Error & { code: string } {
  return Object.assign(new Error('PLUGIN_CALL_CANCELLED: 调用已被取消'), { code: 'PLUGIN_CALL_CANCELLED' });
}

export function throwIfCallCancelled(signal?: AbortSignal): void {
  const effective = signal ?? activeCallSignal();
  if (effective?.aborted) {
    throw cancelledError();
  }
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  const effective = signal ?? activeCallSignal();
  const clamped = Math.max(0, ms);
  if (effective?.aborted) return Promise.reject(cancelledError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelledError());
    };
    const timer = setTimeout(() => {
      effective?.removeEventListener('abort', onAbort);
      resolve();
    }, clamped);
    effective?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 环境级待处理队列（popup / download）与 dialog 的读取口。
 * 实现见 `pending.ts`；队列在环境级，所以别的标签开的 popup 也能被这一条等出来。
 */
export interface PendingSink {
  consumePopup(): { tabId: string; index: number; url: string; title?: string; at: string } | null;
  consumeDownload(): { downloadId: string; url: string; filename: string; at: string } | null;
  dialogOpen(): { type: string; message: string; url: string; sessionId?: string } | null;
  takeDialogEvent(): PageEvent | null;
  /** fileChooser 事件（只在拦截开启期间产生）。 */
  consumeFileChooser(): {
    frameId?: string;
    mode?: string;
    backendNodeId?: number;
    at: string;
  } | null;
  /** `since` 是 `Date.now()` 毫秒；只报动作开始之后产生的 popup/download/dialog。 */
  receiptSince(since: number): ActionReceipt;
  /** 只读窥视未处理的 popup/download/dialog（绝不消费队列，用于尾部冒泡提醒）。 */
  peekUnhandled?(): ActionSideEffects;
}

export interface VisualActionEvent {
  kind: 'click' | 'dblclick' | 'fill' | 'hover' | 'move' | 'drag' | 'select' | 'check' | 'focus';
  x: number;
  y: number;
  rect?: { x: number; y: number; width: number; height: number };
  label?: string;
}

export interface PageContext {
  wc: WebContents;
  /** 发 CDP 命令（会话已 attach）。 */
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  /**
   * 在**指定会话**里发命令（`undefined` = 主会话）。
   *
   * 跨源 iframe 是独立渲染进程，它的 DOM / 盒模型只能在它自己的子会话里问
   * （见 `session.ts` 的 `ChildSession`）。
   */
  sendOn<T = unknown>(sessionId: string | undefined, method: string, params?: Record<string, unknown>): Promise<T>;
  /** 当前挂着的 OOPIF 子会话。 */
  childSessions(): Array<{
    sessionId: string;
    frameId?: string;
    url: string;
    securityOrigin?: string;
    loaderId?: string;
    isSandboxed?: boolean;
  }>;
  /** 输入类命令与「dialog 是否已打开」赛跑，见 controller 的注释。 */
  sendInput(method: string, params: Record<string, unknown>): Promise<void>;
  refs: RefTable;
  /** 选择器 → backendNodeId（`@N` / css / xpath / text= / role= …）。 */
  backendIdFor(target: TargetInput): Promise<number>;
  /** 选择器 → `{ backendNodeId, sessionId }`，保留 OOPIF 子会话信息。 */
  resolveTarget?(target: TargetInput): Promise<{ backendNodeId: number; sessionId?: string }>;
  /** 这个 backendNodeId 属于哪个 frame / 会话（跨源元素才有 sessionId）。 */
  frameOf(backendNodeId: number): Promise<{ frameId: string; sessionId?: string } | undefined>;
  /** 环境级下载句柄（saveAs / cancel / status 用）。 */
  downloadById: (
    downloadId: string,
  ) => { item: Electron.DownloadItem; url: string; filename: string; path: string } | null;
  pending: PendingSink;
  tabIndex: () => number;
  lastActivityAt: () => number;
  /** 当前 tab 的在途非流式请求数（用于精确 networkidle 与 smartSettle）。 */
  inFlightCount?: () => number;
  /** 当前 tab 最近一次主文档导航失败错误（用于诊断 `chrome-error://` 页）。 */
  lastNavigationError?: () => { url: string; error: string; at: string } | null;
  /** 环境级网络同步屏障（导航与页面 fetch 前调用，失败 fail-closed）。 */
  ensureNetworkSynced?: () => Promise<void>;
  /** 当前限定的活动 frameId（空表示全部/主文档）。 */
  activeFrameId?: () => string | undefined;
  /** 脱帧自愈：当已选活动子帧被卸载时重置为空（回到主文档/全帧）。 */
  clearActiveFrame?: (detachedFrameId?: string) => void;
  record: (type: string, message: string) => void;
  /** 可选：记录目标 ref 重绘自愈事件，由动作回执与 ActionDelta 统一消费汇报。 */
  noteHealedRef?: (notice: RefHealNotice) => void;
  /** 可选：读取并清空本次动作期间累积的自愈通知。 */
  consumeHealedRefs?: () => RefHealNotice[];
  /** 可选：上报 AI 动作在主 frame 视口内的坐标与控件框，供透明遮罩渲染轨迹动画（绝不携带输入明文）。 */
  onVisualAction?: (action: VisualActionEvent) => void;
  /** 可选：当前模拟视口额外缩放系数（`Emulation.setDeviceMetricsOverride({ scale })`），默认 `1`。 */
  getVisualScale?: () => number;
  /** 可选：自动化表单写入成功后标记目标标签存在未提交编辑（零载荷）。 */
  onEditDirty?: () => void;
}

export interface AxFrame {
  frameId: string;
  /** 跨源 frame 才有：它自己的 CDP 子会话 id。主 frame 与同源子 frame 都是 `undefined`（都在主会话里）。 */
  sessionId?: string;
  /** 文档加载代号，用于按 frame 精准判定 ref 是否过期。 */
  loaderId?: string;
  url?: string;
  name?: string;
  nodes: Array<Record<string, unknown>>;
}
