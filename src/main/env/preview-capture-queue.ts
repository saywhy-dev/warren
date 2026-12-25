import type {
  EnvironmentThumbnailItem,
  PageKey,
  PreviewCaptureMode,
  PreviewPurpose,
  PreviewRequest,
  WindowSurfaceState,
} from '../../shared/types.ts';

export const DEFAULT_PREVIEW_MAX_CONCURRENCY = 3;
export const DEFAULT_PREVIEW_CAPTURE_TIMEOUT_MS = 5_000;
export const DEFAULT_PREVIEW_BASE_BACKOFF_MS = 4_000;
export const DEFAULT_PREVIEW_MAX_BACKOFF_MS = 60_000;
const MAX_BACKOFF_ENTRIES = 1_024;

export type WindowSurfaceEvent = 'show' | 'hide' | 'minimize' | 'restore' | 'closed';

/** 原生窗口可见性监听最小结构契约（零运行时 electron 依赖，便于受控单测）。 */
export interface WindowSurfaceTargetLike {
  isVisible(): boolean;
  isMinimized(): boolean;
  isDestroyed(): boolean;
  on(event: WindowSurfaceEvent, listener: () => void): unknown;
  off?(event: WindowSurfaceEvent, listener: () => void): unknown;
  removeListener?(event: WindowSurfaceEvent, listener: () => void): unknown;
}

export interface PreviewCaptureTask {
  readonly key: PageKey;
  readonly purpose?: PreviewPurpose;
  readonly requestId?: string;
  readonly request?: PreviewRequest;
}

export interface PreviewCaptureContext {
  readonly signal: AbortSignal;
  readonly mode: PreviewCaptureMode;
  readonly isAbandoned: () => boolean;
}

export interface PreviewCaptureQueueOptions {
  captureOne: (task: PreviewCaptureTask, ctx: PreviewCaptureContext) => Promise<EnvironmentThumbnailItem>;
  maxConcurrency?: number;
  captureTimeoutMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onSurfaceStateChange?: (state: WindowSurfaceState) => void;
  initialSurfaceState?: { visible: boolean; minimized: boolean; destroyed?: boolean };
}

export interface PreviewCaptureQueueStats {
  readonly activeSlots: number;
  readonly maxActiveSlotsSeen: number;
  readonly pendingCount: number;
  readonly inFlightKeys: readonly string[];
  readonly abandonedCount: number;
  readonly backoffEntries: number;
  readonly surfaceState: WindowSurfaceState;
}

interface BackoffRecord {
  failures: number;
  nextRetryAt: number;
  envId: string;
  spaceId: PageKey['spaceId'];
}

interface InternalTask {
  readonly id: string;
  readonly task: PreviewCaptureTask;
  mode: PreviewCaptureMode;
  abandoned: boolean;
  abandonReason?: 'WINDOW_HIDDEN' | 'SUPERSEDED';
  readonly controller: AbortController;
  readonly callerPromise: Promise<EnvironmentThumbnailItem>;
  readonly resolveCaller: (item: EnvironmentThumbnailItem) => void;
  started: boolean;
  timedOut: boolean;
  rawSettled: boolean;
}

/** 构造稳定 PageKey 去重键：含 envId、runId、spaceId、tabId、documentVersion 与可选 frameScope。 */
export function pageKeyId(key: PageKey): string {
  return `${key.envId}|${key.runId ?? ''}|${key.spaceId}|${key.tabId}|${key.documentVersion}|${key.frameScope ?? ''}`;
}

function makeSkippedItem(
  task: PreviewCaptureTask,
  nowMs: number,
  reason: 'WINDOW_HIDDEN' | 'BACKOFF' | 'SUPERSEDED',
  consecutiveFailures: number,
  stale = false,
): EnvironmentThumbnailItem {
  const item: EnvironmentThumbnailItem = {
    envId: task.key.envId,
    space: task.key.spaceId,
    tabId: task.key.tabId,
    documentVersion: task.key.documentVersion,
    actualKey: task.key,
    capturedAt: nowMs,
    skippedReason: reason,
    error: reason,
    consecutiveFailures,
  };
  if (task.purpose !== undefined) item.purpose = task.purpose;
  if (stale) item.stale = true;
  return item;
}

/**
 * 原生窗口可见性门控、按 PageKey 单飞去重与全局并发上限（默认 3）的 UI 缩略图抓图队列。
 * 仅服务于 UI 缩略图（auto-poll / user-manual-refresh），与 Agent CLI `browser.screenshot` 完全解耦。
 */
export class PreviewCaptureQueue {
  #captureOne: PreviewCaptureQueueOptions['captureOne'];
  #maxConcurrency: number;
  #captureTimeoutMs: number;
  #baseBackoffMs: number;
  #maxBackoffMs: number;
  #now: () => number;
  #setTimer: (fn: () => void, ms: number) => unknown;
  #clearTimer: (handle: unknown) => void;
  #onSurfaceStateChange: ((state: WindowSurfaceState) => void) | undefined;
  #surfaceListeners = new Set<(state: WindowSurfaceState) => void>();

  #visible: boolean;
  #minimized: boolean;
  #destroyed: boolean;
  #surfaceGeneration = 1;

  #activeSlots = 0;
  #maxActiveSlotsSeen = 0;
  #abandonedInFlight = 0;
  #pendingQueue: InternalTask[] = [];
  #pendingByKey = new Map<string, InternalTask>();
  #inFlightByKey = new Map<string, InternalTask>();
  #backoff = new Map<string, BackoffRecord>();
  #visibleKeys: Set<string> | null = null;

  #lastCatchupGeneration = 0;
  #catchupPromise: Promise<EnvironmentThumbnailItem[]> | null = null;
  #detachWindow: (() => void) | null = null;
  #disposed = false;

  constructor(options: PreviewCaptureQueueOptions) {
    this.#captureOne = options.captureOne;
    this.#maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_PREVIEW_MAX_CONCURRENCY);
    this.#captureTimeoutMs = Math.max(0, options.captureTimeoutMs ?? DEFAULT_PREVIEW_CAPTURE_TIMEOUT_MS);
    this.#baseBackoffMs = Math.max(1, options.baseBackoffMs ?? DEFAULT_PREVIEW_BASE_BACKOFF_MS);
    this.#maxBackoffMs = Math.max(this.#baseBackoffMs, options.maxBackoffMs ?? DEFAULT_PREVIEW_MAX_BACKOFF_MS);
    this.#now = options.now ?? (() => Date.now());
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle;
      });
    this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.#onSurfaceStateChange = options.onSurfaceStateChange;

    this.#visible = options.initialSurfaceState?.visible ?? true;
    this.#minimized = options.initialSurfaceState?.minimized ?? false;
    this.#destroyed = options.initialSurfaceState?.destroyed ?? false;
  }

  get surfaceVisible(): boolean {
    return this.#visible && !this.#minimized && !this.#destroyed && !this.#disposed;
  }

  get surfaceState(): WindowSurfaceState {
    return {
      visible: this.#visible,
      minimized: this.#minimized,
      surfaceVisible: this.surfaceVisible,
      generation: this.#surfaceGeneration,
    };
  }

  onSurfaceStateChange(listener: (state: WindowSurfaceState) => void): () => void {
    this.#surfaceListeners.add(listener);
    return () => {
      this.#surfaceListeners.delete(listener);
    };
  }

  /** 绑定原生窗口显隐与最小化事件；`startHidden` 用于 `--background` 初始静默启动态。 */
  attachWindow(win: WindowSurfaceTargetLike, options?: { startHidden?: boolean }): () => void {
    this.#detachWindow?.();

    const syncFromWindow = (override?: { visible?: boolean; minimized?: boolean; destroyed?: boolean }): void => {
      const destroyed = override?.destroyed ?? win.isDestroyed();
      const visible = destroyed ? false : (override?.visible ?? win.isVisible());
      const minimized = destroyed ? false : (override?.minimized ?? win.isMinimized());
      this.setSurfaceState({ visible, minimized, destroyed });
    };

    const initialDestroyed = win.isDestroyed();
    const initialVisible = options?.startHidden ? false : !initialDestroyed && win.isVisible();
    const initialMinimized = initialDestroyed ? false : win.isMinimized();
    this.setSurfaceState({ visible: initialVisible, minimized: initialMinimized, destroyed: initialDestroyed });

    const onShow = (): void => syncFromWindow({ visible: true });
    const onHide = (): void => syncFromWindow({ visible: false });
    const onMinimize = (): void => syncFromWindow({ minimized: true });
    const onRestore = (): void => syncFromWindow({ minimized: false });
    const onClosed = (): void => syncFromWindow({ visible: false, minimized: false, destroyed: true });

    const bindings: Array<readonly [WindowSurfaceEvent, () => void]> = [
      ['show', onShow],
      ['hide', onHide],
      ['minimize', onMinimize],
      ['restore', onRestore],
      ['closed', onClosed],
    ];
    for (const [event, handler] of bindings) {
      win.on(event, handler);
    }

    const detach = (): void => {
      for (const [event, handler] of bindings) {
        if (typeof win.off === 'function') {
          win.off(event, handler);
        } else if (typeof win.removeListener === 'function') {
          win.removeListener(event, handler);
        }
      }
      if (this.#detachWindow === detach) {
        this.#detachWindow = null;
      }
    };
    this.#detachWindow = detach;
    return detach;
  }

  /** 更新原生窗口表面状态；由可见转为不可见时立即清空等待队列并标记在途任务为 abandoned。 */
  setSurfaceState(next: { visible?: boolean; minimized?: boolean; destroyed?: boolean }): WindowSurfaceState {
    const prevVisible = this.#visible;
    const prevMinimized = this.#minimized;
    const prevDestroyed = this.#destroyed;
    const prevSurfaceVisible = this.surfaceVisible;

    const visible = next.destroyed ? false : (next.visible ?? this.#visible);
    const minimized = next.destroyed ? false : (next.minimized ?? this.#minimized);
    const destroyed = next.destroyed ?? this.#destroyed;

    const changed = visible !== prevVisible || minimized !== prevMinimized || destroyed !== prevDestroyed;
    this.#visible = visible;
    this.#minimized = minimized;
    this.#destroyed = destroyed;

    const nowSurfaceVisible = this.surfaceVisible;
    if (changed) {
      this.#surfaceGeneration += 1;
      const snapshot = this.surfaceState;
      if (prevSurfaceVisible && !nowSurfaceVisible) {
        this.#cancelPendingAndAbandonInFlight('WINDOW_HIDDEN');
      }
      this.#onSurfaceStateChange?.(snapshot);
      for (const listener of this.#surfaceListeners) {
        listener(snapshot);
      }
      if (nowSurfaceVisible && !prevSurfaceVisible) {
        this.#drain();
      }
    }
    return this.surfaceState;
  }

  /**
   * 更新当前真正处于视口内的可见 `PageKey` 订阅集。
   * 被移除出集合的等待任务立即取消，在途 `auto-poll` 任务标记为 abandoned（保留槽位至底层落定）。
   */
  setVisibleKeys(keys: ReadonlyArray<PageKey>): void {
    const nextSet = new Set<string>();
    for (const key of keys) {
      nextSet.add(pageKeyId(key));
    }
    this.#visibleKeys = nextSet;

    const nowMs = this.#now();
    const keepPending: InternalTask[] = [];
    for (const entry of this.#pendingQueue) {
      if (entry.mode === 'auto-poll' && !nextSet.has(entry.id)) {
        this.#pendingByKey.delete(entry.id);
        entry.abandoned = true;
        entry.abandonReason = 'SUPERSEDED';
        entry.controller.abort();
        entry.resolveCaller(
          makeSkippedItem(entry.task, nowMs, 'SUPERSEDED', this.#backoff.get(entry.id)?.failures ?? 0),
        );
      } else {
        keepPending.push(entry);
      }
    }
    this.#pendingQueue = keepPending;

    for (const entry of this.#inFlightByKey.values()) {
      if (entry.mode === 'auto-poll' && !nextSet.has(entry.id) && !entry.abandoned) {
        entry.abandoned = true;
        entry.abandonReason = 'SUPERSEDED';
        entry.controller.abort();
      }
    }
  }

  /** 清除可见订阅集覆盖（恢复接受所有显式传入的非空请求）。 */
  clearVisibleKeysFilter(): void {
    this.#visibleKeys = null;
  }

  /**
   * 批量抓拍缩略图（共享全局并发槽位与同 `PageKey` 单飞去重）。
   * 空集铁律：传入空数组或 `undefined` 严格返回 `[]`，`captureOne` 调用次数为 `0`。
   */
  async captureBatch(
    tasks?: ReadonlyArray<PreviewCaptureTask>,
    options?: { mode?: PreviewCaptureMode },
  ): Promise<EnvironmentThumbnailItem[]> {
    if (!tasks || tasks.length === 0) return [];
    const mode: PreviewCaptureMode = options?.mode ?? 'auto-poll';
    const nowMs = this.#now();

    // 第一次硬校验：入队前检查窗口原生表面可见性
    if (!this.surfaceVisible) {
      return tasks.map((task) => {
        const failures = this.#backoff.get(pageKeyId(task.key))?.failures ?? 0;
        return makeSkippedItem(task, nowMs, 'WINDOW_HIDDEN', failures);
      });
    }

    const promises: Array<Promise<EnvironmentThumbnailItem>> = [];
    const seenBatch = new Set<string>();

    for (const task of tasks) {
      const id = pageKeyId(task.key);
      if (seenBatch.has(id)) continue;
      seenBatch.add(id);

      if (mode === 'auto-poll' && this.#visibleKeys !== null && !this.#visibleKeys.has(id)) {
        const failures = this.#backoff.get(id)?.failures ?? 0;
        promises.push(Promise.resolve(makeSkippedItem(task, nowMs, 'SUPERSEDED', failures)));
        continue;
      }

      const backoff = this.#backoff.get(id);
      if (mode === 'auto-poll' && backoff && nowMs < backoff.nextRetryAt) {
        promises.push(Promise.resolve(makeSkippedItem(task, nowMs, 'BACKOFF', backoff.failures, true)));
        continue;
      }

      // 同 PageKey 单飞去重：在途任务直接复用同代 Promise，绝不叠加第二个底层 capturePage
      const existingInFlight = this.#inFlightByKey.get(id);
      if (existingInFlight) {
        if (existingInFlight.abandoned) {
          promises.push(
            Promise.resolve(
              makeSkippedItem(task, nowMs, existingInFlight.abandonReason ?? 'SUPERSEDED', backoff?.failures ?? 0),
            ),
          );
        } else {
          promises.push(existingInFlight.callerPromise);
        }
        continue;
      }

      const existingPending = this.#pendingByKey.get(id);
      if (existingPending) {
        if (mode === 'user-manual-refresh') {
          existingPending.mode = 'user-manual-refresh';
        }
        promises.push(existingPending.callerPromise);
        continue;
      }

      const entry = this.#createTask(id, task, mode);
      this.#pendingByKey.set(id, entry);
      this.#pendingQueue.push(entry);
      promises.push(entry.callerPromise);
    }

    this.#drain();
    return Promise.all(promises);
  }

  /**
   * 窗口恢复可见后的单轮合并补抓：同一可见代际内的连发 `restore` + `show` 只触发 1 轮抓拍。
   */
  requestRestoreCatchup(
    visibleRequests: ReadonlyArray<PreviewCaptureTask>,
    options?: { mode?: PreviewCaptureMode },
  ): Promise<EnvironmentThumbnailItem[]> {
    if (!this.surfaceVisible || visibleRequests.length === 0) {
      return Promise.resolve([]);
    }
    if (this.#lastCatchupGeneration === this.#surfaceGeneration) {
      return this.#catchupPromise ?? Promise.resolve([]);
    }
    this.#lastCatchupGeneration = this.#surfaceGeneration;
    const promise = this.captureBatch(visibleRequests, { mode: options?.mode ?? 'auto-poll' });
    this.#catchupPromise = promise;
    return promise;
  }

  /** 清理指定环境的等待任务、在途标记与退避状态（不中断全局其他环境）。 */
  clearEnv(envId: string): void {
    const nowMs = this.#now();
    const keepPending: InternalTask[] = [];
    for (const entry of this.#pendingQueue) {
      if (entry.task.key.envId === envId) {
        this.#pendingByKey.delete(entry.id);
        entry.abandoned = true;
        entry.abandonReason = 'SUPERSEDED';
        entry.controller.abort();
        entry.resolveCaller(makeSkippedItem(entry.task, nowMs, 'SUPERSEDED', 0));
      } else {
        keepPending.push(entry);
      }
    }
    this.#pendingQueue = keepPending;

    for (const entry of this.#inFlightByKey.values()) {
      if (entry.task.key.envId === envId && !entry.abandoned) {
        entry.abandoned = true;
        entry.abandonReason = 'SUPERSEDED';
        entry.controller.abort();
      }
    }

    for (const [id, record] of this.#backoff) {
      if (record.envId === envId) {
        this.#backoff.delete(id);
      }
    }
  }

  stats(): PreviewCaptureQueueStats {
    return {
      activeSlots: this.#activeSlots,
      maxActiveSlotsSeen: this.#maxActiveSlotsSeen,
      pendingCount: this.#pendingQueue.length,
      inFlightKeys: [...this.#inFlightByKey.keys()],
      abandonedCount: this.#abandonedInFlight,
      backoffEntries: this.#backoff.size,
      surfaceState: this.surfaceState,
    };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#detachWindow?.();
    this.#detachWindow = null;
    this.#cancelPendingAndAbandonInFlight('WINDOW_HIDDEN');
    this.#surfaceListeners.clear();
  }

  #createTask(id: string, task: PreviewCaptureTask, mode: PreviewCaptureMode): InternalTask {
    let resolveCaller!: (item: EnvironmentThumbnailItem) => void;
    const callerPromise = new Promise<EnvironmentThumbnailItem>((resolve) => {
      resolveCaller = resolve;
    });
    return {
      id,
      task,
      mode,
      abandoned: false,
      controller: new AbortController(),
      callerPromise,
      resolveCaller,
      started: false,
      timedOut: false,
      rawSettled: false,
    };
  }

  #cancelPendingAndAbandonInFlight(reason: 'WINDOW_HIDDEN' | 'SUPERSEDED'): void {
    const nowMs = this.#now();
    const pending = this.#pendingQueue;
    this.#pendingQueue = [];
    this.#pendingByKey.clear();

    for (const entry of pending) {
      entry.abandoned = true;
      entry.abandonReason = reason;
      entry.controller.abort();
      const failures = this.#backoff.get(entry.id)?.failures ?? 0;
      entry.resolveCaller(makeSkippedItem(entry.task, nowMs, reason, failures));
    }

    for (const entry of this.#inFlightByKey.values()) {
      if (!entry.abandoned) {
        entry.abandoned = true;
        entry.abandonReason = reason;
        entry.controller.abort();
      }
    }
  }

  #drain(): void {
    while (this.#activeSlots < this.#maxConcurrency && this.#pendingQueue.length > 0) {
      // 第二次硬校验：真正发起底层 captureOne 前再次检查表面可见性
      if (!this.surfaceVisible) {
        this.#cancelPendingAndAbandonInFlight('WINDOW_HIDDEN');
        return;
      }

      const entry = this.#pendingQueue.shift()!;
      this.#pendingByKey.delete(entry.id);

      if (entry.abandoned) {
        const failures = this.#backoff.get(entry.id)?.failures ?? 0;
        entry.resolveCaller(makeSkippedItem(entry.task, this.#now(), entry.abandonReason ?? 'SUPERSEDED', failures));
        continue;
      }

      if (entry.mode === 'auto-poll' && this.#visibleKeys !== null && !this.#visibleKeys.has(entry.id)) {
        const failures = this.#backoff.get(entry.id)?.failures ?? 0;
        entry.resolveCaller(makeSkippedItem(entry.task, this.#now(), 'SUPERSEDED', failures));
        continue;
      }

      if (this.#inFlightByKey.has(entry.id)) {
        entry.resolveCaller(
          makeSkippedItem(entry.task, this.#now(), 'SUPERSEDED', this.#backoff.get(entry.id)?.failures ?? 0),
        );
        continue;
      }

      this.#startEntry(entry);
    }
  }

  #startEntry(entry: InternalTask): void {
    entry.started = true;
    this.#activeSlots += 1;
    if (this.#activeSlots > this.#maxActiveSlotsSeen) {
      this.#maxActiveSlotsSeen = this.#activeSlots;
    }
    this.#inFlightByKey.set(entry.id, entry);

    let timeoutHandle: unknown = undefined;
    let callerResolved = false;

    const finishCaller = (item: EnvironmentThumbnailItem): void => {
      if (callerResolved) return;
      callerResolved = true;
      if (timeoutHandle !== undefined) {
        this.#clearTimer(timeoutHandle);
        timeoutHandle = undefined;
      }
      entry.resolveCaller(item);
    };

    if (this.#captureTimeoutMs > 0) {
      timeoutHandle = this.#setTimer(() => {
        timeoutHandle = undefined;
        if (entry.rawSettled || callerResolved) return;
        entry.timedOut = true;
        if (entry.abandoned) {
          const failures = this.#backoff.get(entry.id)?.failures ?? 0;
          finishCaller(makeSkippedItem(entry.task, this.#now(), entry.abandonReason ?? 'WINDOW_HIDDEN', failures));
          return;
        }
        const failures = this.#recordFailure(entry.id, entry.task.key);
        finishCaller({
          envId: entry.task.key.envId,
          space: entry.task.key.spaceId,
          tabId: entry.task.key.tabId,
          documentVersion: entry.task.key.documentVersion,
          actualKey: entry.task.key,
          ...(entry.task.purpose !== undefined ? { purpose: entry.task.purpose } : {}),
          capturedAt: this.#now(),
          error: 'capture timeout',
          stale: true,
          consecutiveFailures: failures,
        });
      }, this.#captureTimeoutMs);
    }

    let rawPromise: Promise<EnvironmentThumbnailItem>;
    try {
      rawPromise = Promise.resolve(
        this.#captureOne(entry.task, {
          signal: entry.controller.signal,
          mode: entry.mode,
          isAbandoned: () => entry.abandoned,
        }),
      );
    } catch (error) {
      rawPromise = Promise.reject(error);
    }

    // 关键不变式：并发槽位与同 PageKey 单飞锁定必须保持到 rawPromise 真实 settle，
    // 防止慢/卡死页面在超时后被重试无限叠加并发冲垮主进程。
    let countedAbandoned = false;
    const markAbandonedCountIfNeeded = (): void => {
      if (entry.abandoned && !countedAbandoned) {
        countedAbandoned = true;
        this.#abandonedInFlight += 1;
      }
    };

    void rawPromise
      .then(
        (result) => {
          entry.rawSettled = true;
          markAbandonedCountIfNeeded();
          if (entry.abandoned || result.skippedReason === 'WINDOW_HIDDEN' || result.skippedReason === 'SUPERSEDED') {
            const reason =
              result.skippedReason === 'SUPERSEDED'
                ? 'SUPERSEDED'
                : (entry.abandonReason ??
                  (result.skippedReason === 'WINDOW_HIDDEN' ? 'WINDOW_HIDDEN' : 'WINDOW_HIDDEN'));
            const failures = this.#backoff.get(entry.id)?.failures ?? 0;
            finishCaller(makeSkippedItem(entry.task, this.#now(), reason, failures));
            return;
          }
          if (entry.timedOut) return;
          if (result.error) {
            const failures = this.#recordFailure(entry.id, entry.task.key);
            finishCaller({
              ...result,
              stale: true,
              consecutiveFailures: failures,
            });
            return;
          }
          this.#recordSuccess(entry.id, entry.task.key);
          finishCaller({
            ...result,
            consecutiveFailures: 0,
          });
        },
        (error) => {
          entry.rawSettled = true;
          markAbandonedCountIfNeeded();
          if (entry.abandoned) {
            const failures = this.#backoff.get(entry.id)?.failures ?? 0;
            finishCaller(makeSkippedItem(entry.task, this.#now(), entry.abandonReason ?? 'WINDOW_HIDDEN', failures));
            return;
          }
          if (entry.timedOut) return;
          const message = error instanceof Error ? error.message : String(error);
          const failures = this.#recordFailure(entry.id, entry.task.key);
          finishCaller({
            envId: entry.task.key.envId,
            space: entry.task.key.spaceId,
            tabId: entry.task.key.tabId,
            documentVersion: entry.task.key.documentVersion,
            actualKey: entry.task.key,
            ...(entry.task.purpose !== undefined ? { purpose: entry.task.purpose } : {}),
            capturedAt: this.#now(),
            error: message,
            stale: true,
            consecutiveFailures: failures,
          });
        },
      )
      .finally(() => {
        if (timeoutHandle !== undefined) {
          this.#clearTimer(timeoutHandle);
          timeoutHandle = undefined;
        }
        this.#inFlightByKey.delete(entry.id);
        this.#activeSlots = Math.max(0, this.#activeSlots - 1);
        if (!this.#disposed && this.surfaceVisible) {
          this.#drain();
        }
      });
  }

  #recordFailure(id: string, key: PageKey): number {
    const existing = this.#backoff.get(id);
    const failures = (existing?.failures ?? 0) + 1;
    const delay = Math.min(this.#maxBackoffMs, this.#baseBackoffMs * 2 ** (failures - 1));
    this.#backoff.delete(id);
    this.#backoff.set(id, {
      failures,
      nextRetryAt: this.#now() + delay,
      envId: key.envId,
      spaceId: key.spaceId,
    });
    while (this.#backoff.size > MAX_BACKOFF_ENTRIES) {
      const oldestKey = this.#backoff.keys().next().value;
      if (oldestKey === undefined) break;
      this.#backoff.delete(oldestKey);
    }
    return failures;
  }

  #recordSuccess(id: string, key: PageKey): void {
    this.#backoff.delete(id);
    // 同环境同空间新代际成功后清理旧代际残留退避记录
    for (const [entryId, record] of this.#backoff) {
      if (record.envId === key.envId && record.spaceId === key.spaceId && entryId !== id) {
        this.#backoff.delete(entryId);
      }
    }
  }
}
