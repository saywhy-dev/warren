import { vi } from 'vitest';
import type { EnvApi } from '@shared/types';

/**
 * 可控异步 IPC 测试桥辅助器（包装 Warren 真实渲染层桥 `window.envApi`）。
 *
 * 保留 `tests/ui/setup.ts` 的默认 mock，仅对指定方法安装手动控制的 deferred 队列，
 * 支撑先发后回的乱序回包测试与持久化拒绝（reject）注入，供后续 W1 F02/F09 等测试复用。
 */
export type AsyncEnvApiMethod = {
  [K in keyof EnvApi]-?: NonNullable<EnvApi[K]> extends (...args: never[]) => Promise<unknown> ? K : never;
}[keyof EnvApi];

type MethodArgs<K extends AsyncEnvApiMethod> = Parameters<NonNullable<EnvApi[K]>>;
type MethodValue<K extends AsyncEnvApiMethod> = Awaited<ReturnType<NonNullable<EnvApi[K]>>>;

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly settled: boolean;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

export function createDeferred<T>(): Deferred<T> {
  let settled = false;
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    rejectFn = (reason) => {
      if (settled) return;
      settled = true;
      reject(reason);
    };
  });
  return {
    promise,
    get settled() {
      return settled;
    },
    resolve: resolveFn,
    reject: rejectFn,
  };
}

export type BridgeCallStatus = 'pending' | 'resolved' | 'rejected';

export interface BridgeCallRecord<K extends AsyncEnvApiMethod = AsyncEnvApiMethod> {
  readonly index: number;
  readonly globalOrder: number;
  readonly method: K;
  readonly args: MethodArgs<K>;
  readonly deferred: Deferred<MethodValue<K>>;
  readonly status: BridgeCallStatus;
  resolve: (value: MethodValue<K>) => void;
  reject: (reason: unknown) => void;
}

export interface ControllableMethodHandle<K extends AsyncEnvApiMethod> {
  readonly method: K;
  readonly calls: BridgeCallRecord<K>[];
  readonly pending: BridgeCallRecord<K>[];
  readonly mock: ReturnType<typeof vi.fn>;
  resolve: (index: number, value: MethodValue<K>) => void;
  reject: (index: number, reason: unknown) => void;
  resolveLatest: (value: MethodValue<K>) => void;
  rejectLatest: (reason: unknown) => void;
  restore: () => void;
}

export interface ControllableBridgeOptions {
  target?: EnvApi;
  onCall?: (record: BridgeCallRecord<AsyncEnvApiMethod>) => void;
  nextOrder?: () => number;
}

function getCall<K extends AsyncEnvApiMethod>(calls: BridgeCallRecord<K>[], index: number): BridgeCallRecord<K> {
  const record = calls[index];
  if (!record) {
    throw new Error(`可控桥不存在第 ${index} 次调用记录（当前共 ${calls.length} 次）`);
  }
  return record;
}

/**
 * 包装 `window.envApi[method]` 为可控 deferred 队列；不破坏其他未指定方法的默认 mock。
 */
export function installControllableMethod<K extends AsyncEnvApiMethod>(
  method: K,
  options: ControllableBridgeOptions = {},
): ControllableMethodHandle<K> {
  const target = options.target ?? window.__WARREN_TEST_ENV_API__;
  if (!target) {
    throw new Error('window.__WARREN_TEST_ENV_API__ 未初始化，请先在测试中运行 setup.ts 或 installMockEnvApi()');
  }
  const original = target[method];
  const calls: BridgeCallRecord<K>[] = [];
  let orderCounter = 0;

  const mock = vi.fn((...args: MethodArgs<K>): Promise<MethodValue<K>> => {
    const deferred = createDeferred<MethodValue<K>>();
    let status: BridgeCallStatus = 'pending';
    const globalOrder = options.nextOrder ? options.nextOrder() : orderCounter++;
    const record: BridgeCallRecord<K> = {
      index: calls.length,
      globalOrder,
      method,
      args,
      deferred,
      get status() {
        return status;
      },
      resolve(value: MethodValue<K>) {
        if (status === 'pending') status = 'resolved';
        deferred.resolve(value);
      },
      reject(reason: unknown) {
        if (status === 'pending') status = 'rejected';
        deferred.reject(reason);
      },
    };
    calls.push(record);
    options.onCall?.(record as unknown as BridgeCallRecord<AsyncEnvApiMethod>);
    return deferred.promise;
  });

  Object.defineProperty(target, method, {
    value: mock,
    configurable: true,
    writable: true,
  });

  return {
    method,
    calls,
    get pending() {
      return calls.filter((call) => call.status === 'pending');
    },
    mock,
    resolve(index, value) {
      getCall(calls, index).resolve(value);
    },
    reject(index, reason) {
      getCall(calls, index).reject(reason);
    },
    resolveLatest(value) {
      getCall(calls, calls.length - 1).resolve(value);
    },
    rejectLatest(reason) {
      getCall(calls, calls.length - 1).reject(reason);
    },
    restore() {
      if (target[method] !== mock) return;
      Object.defineProperty(target, method, {
        value: original,
        configurable: true,
        writable: true,
      });
    },
  };
}

export interface ControllableBridgeHandle<M extends readonly AsyncEnvApiMethod[]> {
  readonly methods: { [K in M[number]]: ControllableMethodHandle<K> };
  readonly calls: BridgeCallRecord<AsyncEnvApiMethod>[];
  restoreAll: () => void;
}

/**
 * 批量包装 `window.envApi` 上的多个异步方法，并共享按发起先后排列的 `calls` 历史。
 */
export function installControllableBridge<const M extends readonly AsyncEnvApiMethod[]>(
  methodNames: M,
  target: EnvApi = window.__WARREN_TEST_ENV_API__!,
): ControllableBridgeHandle<M> {
  const sharedCalls: BridgeCallRecord<AsyncEnvApiMethod>[] = [];
  const handles = {} as { [K in M[number]]: ControllableMethodHandle<K> };
  const uniqueMethods = [...new Set(methodNames)] as M[number][];
  let nextGlobalOrder = 0;

  for (const name of uniqueMethods) {
    handles[name] = installControllableMethod(name, {
      target,
      nextOrder: () => nextGlobalOrder++,
      onCall: (record) => {
        sharedCalls.push(record);
      },
    }) as ControllableMethodHandle<M[number]>;
  }

  return {
    methods: handles,
    calls: sharedCalls,
    restoreAll() {
      for (const name of uniqueMethods) {
        handles[name].restore();
      }
    },
  };
}
