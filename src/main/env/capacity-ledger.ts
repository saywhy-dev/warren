/**
 * 跨环境代际容量账本与准入协调器（F05 / F19-StepC）。
 *
 * - 每次 `start` / `wake` 分配单调新 `runId`，仅按 `(envId, runId)` 严格校验状态迁移与释放；
 * - 仅串行化微秒级准入决策，不串行化异步页面加载；
 * - 稳态（非动态降额保护超限期）恒守 `reserved + resident <= effectiveMax`（`0` 表示无上限）。
 * 纯模块、零 electron 依赖。
 */
import type { EnvRunPhase } from '../../shared/types/environment.ts';

export type SlotState = 'reserved' | 'resident';
export type AcquireKind = 'start' | 'wake';
export type ExitPhase = 'hibernating' | 'stopping';
export type FinalPhase = 'stopped' | 'dormant' | 'failed' | 'removed';

export interface CapacityBlockedDetails {
  readonly max: number;
  readonly reserved: number;
  readonly resident: number;
  readonly protectedReasons: Readonly<Record<string, number>>;
  readonly overCapacityProtected: boolean;
  readonly reason: 'protected' | 'wait-timeout' | 'aborted' | 'over-capacity-protected';
}

export class CapacityBlockedError extends Error {
  readonly code = 'CAPACITY_BLOCKED';
  readonly details: CapacityBlockedDetails;

  constructor(message: string, details: CapacityBlockedDetails) {
    super(message);
    this.name = 'CapacityBlockedError';
    this.details = details;
  }
}

export interface SlotFailureInfo {
  readonly stage?: 'quota' | 'session' | 'proxy' | 'views' | 'restore';
  readonly reason?: string;
  readonly fallbackBase?: 'stopped' | 'dormant';
}

export interface SlotLease {
  readonly envId: string;
  readonly runId: string;
  readonly kind: AcquireKind;
  readonly state: SlotState;
  readonly phase: EnvRunPhase;
  readonly reused: boolean;
}

export interface CapacitySnapshot {
  readonly maxRunning: number;
  readonly reserved: number;
  readonly resident: number;
  readonly exiting: number;
  readonly queued: number;
  readonly overCapacityProtected: boolean;
  readonly slots: ReadonlyArray<{
    readonly envId: string;
    readonly runId: string;
    readonly state: SlotState;
    readonly phase: EnvRunPhase;
  }>;
}

export interface AcquireOptions {
  readonly signal?: AbortSignal;
  readonly waitTimeoutMs?: number;
}

export type SyncAcquireResult =
  { readonly ok: true; readonly lease: SlotLease } | { readonly ok: false; readonly error: CapacityBlockedError };

export interface CapacityLedgerDeps {
  maxRunning: number;
  defaultWaitTimeoutMs?: number;
  /** 尝试回收一个可安全释放的 resident 环境并等待其完成 releaseSlot；返回是否成功释放。 */
  evictOne?: (requestingEnvId: string) => boolean | Promise<boolean>;
  /** 返回当前受保护原因计数分布，用于 `CAPACITY_BLOCKED` 诊断上下文。 */
  getProtectedReasons?: () => Record<string, number>;
}

interface ActiveSlot {
  envId: string;
  runId: string;
  kind: AcquireKind;
  state: SlotState;
  phase: EnvRunPhase;
}

interface QueuedWaiter {
  envId: string;
  kind: AcquireKind;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
  resolve: (lease: SlotLease) => void;
  reject: (error: unknown) => void;
}

const DEFAULT_WAIT_TIMEOUT_MS = 5_000;

function normalizeMaxRunning(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function isExitingPhase(phase: EnvRunPhase): boolean {
  return phase === 'hibernating' || phase === 'stopping';
}

function toLease(slot: ActiveSlot, reused: boolean): SlotLease {
  return {
    envId: slot.envId,
    runId: slot.runId,
    kind: slot.kind,
    state: slot.state,
    phase: slot.phase,
    reused,
  };
}

export class CapacityLedger {
  #maxRunning: number;
  #defaultWaitTimeoutMs: number;
  #evictOne?: CapacityLedgerDeps['evictOne'];
  #getProtectedReasons?: CapacityLedgerDeps['getProtectedReasons'];
  #slots = new Map<string, ActiveSlot>();
  #lastPhase = new Map<string, { phase: EnvRunPhase; runId: string | null; failure?: SlotFailureInfo }>();
  #waiters: QueuedWaiter[] = [];
  #runSeq = 0;
  #overCapacityProtected = false;
  #pumping = false;
  #pumpScheduled = false;
  #reclaimVersion = 0;
  #pendingPumpKick = false;

  constructor(deps: CapacityLedgerDeps) {
    this.#maxRunning = normalizeMaxRunning(deps.maxRunning);
    this.#defaultWaitTimeoutMs =
      typeof deps.defaultWaitTimeoutMs === 'number' &&
      Number.isFinite(deps.defaultWaitTimeoutMs) &&
      deps.defaultWaitTimeoutMs > 0
        ? Math.floor(deps.defaultWaitTimeoutMs)
        : DEFAULT_WAIT_TIMEOUT_MS;
    this.#evictOne = deps.evictOne;
    this.#getProtectedReasons = deps.getProtectedReasons;
  }

  get maxRunning(): number {
    return this.#maxRunning;
  }

  get overCapacityProtected(): boolean {
    return this.#overCapacityProtected;
  }

  snapshot(): CapacitySnapshot {
    let reserved = 0;
    let resident = 0;
    let exiting = 0;
    const slots: Array<{ envId: string; runId: string; state: SlotState; phase: EnvRunPhase }> = [];
    for (const slot of this.#slots.values()) {
      if (slot.state === 'reserved') reserved += 1;
      else resident += 1;
      if (isExitingPhase(slot.phase)) exiting += 1;
      slots.push({ envId: slot.envId, runId: slot.runId, state: slot.state, phase: slot.phase });
    }
    return {
      maxRunning: this.#maxRunning,
      reserved,
      resident,
      exiting,
      queued: this.#waiters.length,
      overCapacityProtected: this.#overCapacityProtected,
      slots,
    };
  }

  phaseOf(envId: string): EnvRunPhase {
    const active = this.#slots.get(envId);
    if (active) return active.phase;
    if (this.#waiters.some((waiter) => waiter.envId === envId && !waiter.settled)) return 'queued';
    return this.#lastPhase.get(envId)?.phase ?? 'stopped';
  }

  activeRunIdOf(envId: string): string | null {
    return this.#slots.get(envId)?.runId ?? null;
  }

  /**
   * 异步准入路径：
   * - 同 `envId` 已处于非退出活跃态时直接复用；
   * - 有余量立刻预留并返回，不阻塞后续并行加载；
   * - 槽满时优先在串行泵内调 `evictOne`，若存在在途退出或预留转换则 FIFO 有界等待，
   *   全受保护且无可预期腾位时立即抛出 `CAPACITY_BLOCKED`。
   */
  acquireSlot(envId: string, kind: AcquireKind, options: AcquireOptions = {}): Promise<SlotLease> {
    if (options.signal?.aborted) {
      return Promise.reject(this.#makeBlockedError('aborted', `环境 ${envId} 准入已取消`));
    }

    const existing = this.#slots.get(envId);
    if (existing && !isExitingPhase(existing.phase)) {
      return Promise.resolve(toLease(existing, true));
    }

    if (this.#isAdmissionFrozen()) {
      return Promise.reject(
        this.#makeBlockedError('over-capacity-protected', `容量处于降额保护超限状态，暂缓环境 ${envId} 新准入`),
      );
    }

    // 快速路径：无排队等待者、目标本身未在退出且有余量时同步完成预留
    if (this.#waiters.length === 0 && !existing && this.#hasFreeSlot()) {
      return Promise.resolve(this.#reserve(envId, kind));
    }

    const timeoutMs =
      typeof options.waitTimeoutMs === 'number' && Number.isFinite(options.waitTimeoutMs) && options.waitTimeoutMs > 0
        ? Math.floor(options.waitTimeoutMs)
        : this.#defaultWaitTimeoutMs;

    return new Promise<SlotLease>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        envId,
        kind,
        settled: false,
        signal: options.signal,
        resolve,
        reject,
      };

      const cleanup = (): void => {
        if (waiter.timer !== undefined) {
          clearTimeout(waiter.timer);
          waiter.timer = undefined;
        }
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener('abort', waiter.onAbort);
          waiter.onAbort = undefined;
        }
      };

      const origResolve = resolve;
      const origReject = reject;
      waiter.resolve = (lease) => {
        if (waiter.settled) return;
        waiter.settled = true;
        cleanup();
        origResolve(lease);
      };
      waiter.reject = (error) => {
        if (waiter.settled) return;
        waiter.settled = true;
        cleanup();
        origReject(error);
      };

      if (options.signal) {
        waiter.onAbort = () => {
          this.#removeWaiter(waiter);
          waiter.reject(this.#makeBlockedError('aborted', `环境 ${envId} 等待容量槽位时已取消`));
          this.#schedulePump();
        };
        options.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      waiter.timer = setTimeout(() => {
        this.#removeWaiter(waiter);
        waiter.reject(this.#makeBlockedError('wait-timeout', `环境 ${envId} 等待容量槽位超时 (${timeoutMs}ms)`));
        this.#schedulePump();
      }, timeoutMs);

      this.#waiters.push(waiter);
      this.#schedulePump();
    });
  }

  /**
   * 同步原子准入快路径（供同步 `wake()` / `dispatchRpc` 使用）。
   * 槽满且无法同步回收时立即返回 `{ ok: false, error: CapacityBlockedError }`。
   */
  tryAcquireSlotSync(
    envId: string,
    kind: AcquireKind,
    tryEvictSync?: (requestingEnvId: string) => boolean,
  ): SyncAcquireResult {
    const existing = this.#slots.get(envId);
    if (existing) {
      if (!isExitingPhase(existing.phase)) {
        return { ok: true, lease: toLease(existing, true) };
      }
      return {
        ok: false,
        error: this.#makeBlockedError('protected', `环境 ${envId} 正在退出释放中，暂不可同步重新准入`),
      };
    }

    if (this.#isAdmissionFrozen()) {
      return {
        ok: false,
        error: this.#makeBlockedError('over-capacity-protected', `容量处于降额保护超限状态，暂缓环境 ${envId} 新准入`),
      };
    }

    if (this.#hasFreeSlot()) {
      return { ok: true, lease: this.#reserve(envId, kind) };
    }

    if (tryEvictSync) {
      const evicted = tryEvictSync(envId);
      if (evicted === true && !this.#isAdmissionFrozen() && this.#hasFreeSlot()) {
        return { ok: true, lease: this.#reserve(envId, kind) };
      }
    }

    return {
      ok: false,
      error: this.#makeBlockedError(
        this.#isAdmissionFrozen() ? 'over-capacity-protected' : 'protected',
        `已达并发运行上限 ${this.#maxRunning}，无可回收槽位供环境 ${envId} 准入`,
      ),
    };
  }

  /** 将已预留代际晋升为 `resident` / `ready`。严格核对 `(envId, runId)`。 */
  promoteToResident(envId: string, runId: string): boolean {
    const slot = this.#slots.get(envId);
    if (!slot || slot.runId !== runId) return false;
    if (slot.phase !== 'starting' && slot.phase !== 'waking') return false;
    slot.state = 'resident';
    slot.phase = 'ready';
    this.#lastPhase.set(envId, { phase: 'ready', runId });
    this.#reclaimVersion += 1;
    this.#schedulePump(true);
    return true;
  }

  /** 标记代际开始退出（仍占位，直至 `releaseSlot`）。严格核对 `(envId, runId)`。 */
  beginExit(envId: string, runId: string, phase: ExitPhase): boolean {
    const slot = this.#slots.get(envId);
    if (!slot || slot.runId !== runId) return false;
    if (isExitingPhase(slot.phase)) return false;
    slot.phase = phase;
    this.#lastPhase.set(envId, { phase, runId });
    this.#schedulePump(true);
    return true;
  }

  /** 当环境无活跃槽位（如休眠态执行 stop/remove）时同步终态，防止 `#lastPhase` 残留旧阶段。 */
  markInactivePhase(envId: string, finalPhase: FinalPhase): void {
    if (this.#slots.has(envId)) return;
    if (finalPhase === 'removed') {
      this.#lastPhase.delete(envId);
    } else {
      this.#lastPhase.set(envId, { phase: finalPhase, runId: null });
    }
  }

  /**
   * 幂等释放 `(envId, runId)` 所占槽位。
   * 旧代 `runId` 的迟到 `finally` 绝不会释放同 `envId` 新代 `runId` 的槽位。
   */
  releaseSlot(envId: string, runId: string, finalPhase: FinalPhase, failureInfo?: SlotFailureInfo): boolean {
    const slot = this.#slots.get(envId);
    if (!slot || slot.runId !== runId) return false;
    this.#slots.delete(envId);
    if (finalPhase === 'removed') {
      this.#lastPhase.delete(envId);
    } else {
      this.#lastPhase.set(envId, { phase: finalPhase, runId, ...(failureInfo ? { failure: failureInfo } : {}) });
    }
    this.#reclaimVersion += 1;
    this.#syncOverCapacityFlag();
    this.#schedulePump(true);
    return true;
  }

  /**
   * 动态调整并发上限：
   * - 降额且当前超额时先取消尚未获槽的等待者，再触发安全回收回调；
   * - 若因受保护仍有余量超额，置位 `overCapacityProtected = true` 并冻结新准入，直至占用回落 `<= newMax`。
   */
  setMaxRunning(newMax: number, onReclaimNeeded?: (excessCount: number) => void): void {
    const normalized = normalizeMaxRunning(newMax);
    this.#maxRunning = normalized;
    this.#reclaimVersion += 1;

    if (normalized === 0 || this.#slots.size <= normalized) {
      this.#overCapacityProtected = false;
      this.#schedulePump(true);
      return;
    }

    if (this.#slots.size > normalized) {
      const waiters = this.#waiters.splice(0, this.#waiters.length);
      for (const waiter of waiters) {
        waiter.reject(
          this.#makeBlockedError('over-capacity-protected', `并发上限已下调至 ${normalized}，尚未获槽的排队请求已取消`),
        );
      }
      const excess = this.#slots.size - normalized;
      // 回调前先置位保护冻结，避免回调期间重入新准入
      this.#overCapacityProtected = true;
      onReclaimNeeded?.(excess);
      this.#overCapacityProtected = this.#slots.size > normalized;
    }

    this.#syncOverCapacityFlag();
    this.#schedulePump(true);
  }

  #reserve(envId: string, kind: AcquireKind): SlotLease {
    const runId = `run-${++this.#runSeq}`;
    const phase: EnvRunPhase = kind === 'start' ? 'starting' : 'waking';
    const slot: ActiveSlot = { envId, runId, kind, state: 'reserved', phase };
    this.#slots.set(envId, slot);
    this.#lastPhase.set(envId, { phase, runId });
    return toLease(slot, false);
  }

  #hasFreeSlot(): boolean {
    return this.#maxRunning === 0 || this.#slots.size < this.#maxRunning;
  }

  #isAdmissionFrozen(): boolean {
    if (!this.#overCapacityProtected) return false;
    if (this.#maxRunning === 0 || this.#slots.size <= this.#maxRunning) {
      this.#overCapacityProtected = false;
      return false;
    }
    return true;
  }

  #syncOverCapacityFlag(): void {
    if (this.#overCapacityProtected && (this.#maxRunning === 0 || this.#slots.size <= this.#maxRunning)) {
      this.#overCapacityProtected = false;
    }
  }

  #removeWaiter(target: QueuedWaiter): void {
    const idx = this.#waiters.indexOf(target);
    if (idx !== -1) this.#waiters.splice(idx, 1);
  }

  #makeBlockedError(reason: CapacityBlockedDetails['reason'], message: string): CapacityBlockedError {
    let reserved = 0;
    let resident = 0;
    for (const slot of this.#slots.values()) {
      if (slot.state === 'reserved') reserved += 1;
      else resident += 1;
    }
    const protectedReasons = this.#getProtectedReasons ? { ...this.#getProtectedReasons() } : {};
    return new CapacityBlockedError(message, {
      max: this.#maxRunning,
      reserved,
      resident,
      protectedReasons,
      overCapacityProtected: this.#overCapacityProtected,
      reason,
    });
  }

  #hasTransitioningSlot(): boolean {
    for (const slot of this.#slots.values()) {
      if (slot.state === 'reserved' || isExitingPhase(slot.phase)) return true;
    }
    return false;
  }

  #schedulePump(isStateChange = false): void {
    if (this.#waiters.length === 0) return;
    if (this.#pumping) {
      if (isStateChange) this.#pendingPumpKick = true;
      return;
    }
    if (this.#pumpScheduled) return;
    this.#pumpScheduled = true;
    queueMicrotask(() => {
      this.#pumpScheduled = false;
      void this.#pump();
    });
  }

  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      while (this.#waiters.length > 0) {
        this.#syncOverCapacityFlag();
        // 清理已结算的队首条目
        if (this.#waiters[0].settled) {
          this.#waiters.shift();
          continue;
        }

        // 若当前有空位且仅因队首环境自身仍在退出，允许后续不同环境先通过
        if (this.#hasFreeSlot() && !this.#isAdmissionFrozen()) {
          const runnableIdx = this.#waiters.findIndex((waiter) => {
            if (waiter.settled) return false;
            const existing = this.#slots.get(waiter.envId);
            return !existing || !isExitingPhase(existing.phase);
          });
          if (runnableIdx === -1) break;
          const [waiter] = this.#waiters.splice(runnableIdx, 1);
          const existing = this.#slots.get(waiter.envId);
          if (existing && !isExitingPhase(existing.phase)) {
            waiter.resolve(toLease(existing, true));
          } else {
            waiter.resolve(this.#reserve(waiter.envId, waiter.kind));
          }
          continue;
        }

        const waiter = this.#waiters[0];
        const existing = this.#slots.get(waiter.envId);
        if (existing && !isExitingPhase(existing.phase)) {
          this.#waiters.shift();
          waiter.resolve(toLease(existing, true));
          continue;
        }

        if (this.#isAdmissionFrozen()) {
          this.#waiters.shift();
          waiter.reject(
            this.#makeBlockedError(
              'over-capacity-protected',
              `容量处于降额保护超限状态，暂缓环境 ${waiter.envId} 新准入`,
            ),
          );
          continue;
        }

        // 若队首自身正在退出，等待其 releaseSlot 触发下轮泵
        if (existing && isExitingPhase(existing.phase)) {
          break;
        }

        // 槽满：先尝试通过注入回调回收一个 resident 槽位
        if (this.#evictOne) {
          const beforeCount = this.#slots.size;
          const versionBefore = this.#reclaimVersion;
          let evicted = false;
          try {
            evicted = (await this.#evictOne(waiter.envId)) === true;
          } catch (error) {
            if (!waiter.settled) {
              this.#removeWaiter(waiter);
              waiter.reject(error);
            }
            continue;
          }
          if (waiter.settled) continue;
          // 防止异常 evictOne 返回 true 但并未实际释放槽位引发死循环
          if (evicted && this.#slots.size < beforeCount) {
            continue;
          }
          // 若回收期间有其他槽位晋升/释放/上限调整，重新评估而非误报 CAPACITY_BLOCKED
          if (this.#reclaimVersion !== versionBefore) {
            continue;
          }
        }

        // 再次确认状态（evictOne 期间可能已发生晋升/释放/降额）
        if (this.#isAdmissionFrozen()) {
          this.#removeWaiter(waiter);
          waiter.reject(
            this.#makeBlockedError(
              'over-capacity-protected',
              `容量处于降额保护超限状态，暂缓环境 ${waiter.envId} 新准入`,
            ),
          );
          continue;
        }
        if (this.#hasFreeSlot()) continue;

        if (this.#hasTransitioningSlot()) {
          break;
        }

        this.#removeWaiter(waiter);
        waiter.reject(
          this.#makeBlockedError('protected', `已达并发运行上限 ${this.#maxRunning}，全部槽位受保护无法回收`),
        );
      }
    } finally {
      this.#pumping = false;
      if (this.#pendingPumpKick && this.#waiters.length > 0) {
        this.#pendingPumpKick = false;
        this.#schedulePump();
      } else {
        this.#pendingPumpKick = false;
      }
    }
  }
}
