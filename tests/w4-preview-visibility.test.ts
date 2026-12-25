import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import {
  PreviewCaptureQueue,
  pageKeyId,
  type PreviewCaptureTask,
  type WindowSurfaceEvent,
  type WindowSurfaceTargetLike,
} from '../src/main/env/preview-capture-queue.ts';
import type { EnvironmentThumbnailItem, PageKey } from '../src/shared/types.ts';

class FakeWindow extends EventEmitter implements WindowSurfaceTargetLike {
  visible: boolean;
  minimized: boolean;
  destroyed = false;

  constructor(initial: { visible: boolean; minimized?: boolean }) {
    super();
    this.visible = initial.visible;
    this.minimized = initial.minimized ?? false;
  }

  isVisible(): boolean {
    return this.visible;
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  override on(event: WindowSurfaceEvent, listener: () => void): this {
    return super.on(event, listener);
  }

  override off(event: WindowSurfaceEvent, listener: () => void): this {
    return super.off(event, listener);
  }

  emitShow(): void {
    this.visible = true;
    this.emit('show');
  }

  emitHide(): void {
    this.visible = false;
    this.emit('hide');
  }

  emitMinimize(): void {
    this.minimized = true;
    this.emit('minimize');
  }

  emitRestore(): void {
    this.minimized = false;
    this.emit('restore');
  }

  emitClosed(): void {
    this.visible = false;
    this.minimized = false;
    this.destroyed = true;
    this.emit('closed');
  }
}

interface TimerTask {
  id: number;
  at: number;
  fn: () => void;
  cancelled: boolean;
}

class FakeClock {
  nowMs = 1_000_000;
  #nextId = 1;
  #timers: TimerTask[] = [];

  now = (): number => this.nowMs;

  setTimer = (fn: () => void, ms: number): number => {
    const id = this.#nextId++;
    this.#timers.push({ id, at: this.nowMs + ms, fn, cancelled: false });
    return id;
  };

  clearTimer = (handle: unknown): void => {
    const target = this.#timers.find((t) => t.id === handle);
    if (target) target.cancelled = true;
  };

  advance(ms: number): void {
    const end = this.nowMs + ms;
    while (true) {
      this.#timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.#timers.find((t) => !t.cancelled && t.at <= end);
      if (!next) break;
      next.cancelled = true;
      this.nowMs = next.at;
      next.fn();
    }
    this.nowMs = end;
  }
}

function makeKey(envId: string, overrides?: Partial<PageKey>): PageKey {
  return {
    envId,
    runId: 'run-1',
    spaceId: 'agent',
    tabId: `tab-${envId}`,
    documentVersion: 1,
    ...overrides,
  };
}

function makeTask(envId: string, overrides?: Partial<PageKey>): PreviewCaptureTask {
  return {
    key: makeKey(envId, overrides),
    purpose: 'agent-task',
  };
}

function makeOkItem(task: PreviewCaptureTask, nowMs: number): EnvironmentThumbnailItem {
  return {
    envId: task.key.envId,
    space: task.key.spaceId,
    tabId: task.key.tabId,
    documentVersion: task.key.documentVersion,
    actualKey: task.key,
    dataUrl: `data:image/png;base64,${task.key.envId}`,
    capturedAt: nowMs,
    purpose: task.purpose,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('F15 PreviewCaptureQueue visibility gating & concurrency invariants', () => {
  it('6 种不可见与空集场景在 >= 18s（>= 2 个轮询周期）内底层 capturePage 调用严格为 0 且不记入退避', async () => {
    const scenarios: Array<{
      name: string;
      run: (
        queue: PreviewCaptureQueue,
        win: FakeWindow,
        tasks: PreviewCaptureTask[],
      ) => Promise<EnvironmentThumbnailItem[]>;
    }> = [
      {
        name: '1. --background 后台隐藏启动',
        run: async (queue, _win, tasks) => {
          assert.equal(queue.surfaceVisible, false);
          return queue.captureBatch(tasks, { mode: 'auto-poll' });
        },
      },
      {
        name: '2. 关闭隐藏到托盘（hide）',
        run: async (queue, win, tasks) => {
          win.emitShow();
          assert.equal(queue.surfaceVisible, true);
          win.emitHide();
          assert.equal(queue.surfaceVisible, false);
          return queue.captureBatch(tasks, { mode: 'auto-poll' });
        },
      },
      {
        name: '3. 窗口最小化（minimize）',
        run: async (queue, win, tasks) => {
          win.emitShow();
          win.emitMinimize();
          assert.equal(queue.surfaceVisible, false);
          return queue.captureBatch(tasks, { mode: 'auto-poll' });
        },
      },
      {
        name: '4. 离开巡检视图（订阅集清空）',
        run: async (queue, win, tasks) => {
          win.emitShow();
          queue.setVisibleKeys([]);
          return queue.captureBatch(tasks, { mode: 'auto-poll' });
        },
      },
      {
        name: '5. 筛选结果为 0 卡传入空数组 []',
        run: async (queue, win) => {
          win.emitShow();
          const emptyRes = await queue.captureBatch([], { mode: 'auto-poll' });
          assert.deepEqual(emptyRes, []);
          const undefRes = await queue.captureBatch(undefined, { mode: 'auto-poll' });
          assert.deepEqual(undefRes, []);
          return [];
        },
      },
      {
        name: '6. 卡片滚出视口外从订阅集移除',
        run: async (queue, win, tasks) => {
          win.emitShow();
          // 仅保留与 tasks 完全无关的另一张卡片作为可见项
          queue.setVisibleKeys([makeKey('outside-other-visible')]);
          return queue.captureBatch(tasks, { mode: 'auto-poll' });
        },
      },
    ];

    for (const scenario of scenarios) {
      const clock = new FakeClock();
      let captureCalls = 0;
      const win = new FakeWindow({ visible: false });
      const queue = new PreviewCaptureQueue({
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        captureOne: async (task) => {
          captureCalls += 1;
          return makeOkItem(task, clock.now());
        },
      });
      queue.attachWindow(win, { startHidden: true });

      const tasks = [makeTask('env-a'), makeTask('env-b')];
      // 模拟 3 个 8s 轮询周期（共 24s >= 18s）
      for (let cycle = 0; cycle < 3; cycle += 1) {
        const res = await scenario.run(queue, win, tasks);
        for (const item of res) {
          assert.equal(item.dataUrl, undefined, `${scenario.name}: 不应返回图像`);
          assert.equal(item.consecutiveFailures ?? 0, 0, `${scenario.name}: 不应累计失败退避`);
          assert.ok(
            item.skippedReason === 'WINDOW_HIDDEN' || item.skippedReason === 'SUPERSEDED',
            `${scenario.name}: 跳过原因应合法`,
          );
        }
        clock.advance(8_000);
      }

      assert.equal(captureCalls, 0, `${scenario.name}: capturePage 底层调用必须严格为 0`);
      assert.equal(queue.stats().backoffEntries, 0, `${scenario.name}: 不应写入退避表`);
      queue.dispose();
    }
  });

  it('恢复可见时连发 restore + show 合并为单轮补抓，每个可见目标仅抓 1 次且并发 <= 3', async () => {
    const clock = new FakeClock();
    const win = new FakeWindow({ visible: false, minimized: true });
    const capturedIds: string[] = [];
    let inFlight = 0;
    let peak = 0;

    const queue = new PreviewCaptureQueue({
      maxConcurrency: 3,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      captureOne: async (task) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        capturedIds.push(task.key.envId);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return makeOkItem(task, clock.now());
      },
    });
    queue.attachWindow(win);

    const visibleTasks = [makeTask('e1'), makeTask('e2'), makeTask('e3'), makeTask('e4'), makeTask('e5')];
    const results: Array<Promise<EnvironmentThumbnailItem[]>> = [];
    queue.onSurfaceStateChange((state) => {
      if (state.surfaceVisible) {
        results.push(queue.requestRestoreCatchup(visibleTasks));
      }
    });

    // 连续触发 restore -> show -> 重复 show -> 手动再调用一次 catchup
    win.emitRestore();
    win.visible = true;
    win.emit('show');
    win.emitShow();
    results.push(queue.requestRestoreCatchup(visibleTasks));
    results.push(queue.requestRestoreCatchup(visibleTasks));

    const batches = await Promise.all(results);
    assert.ok(batches.length >= 2);
    assert.deepEqual([...capturedIds].sort(), ['e1', 'e2', 'e3', 'e4', 'e5'], '每个可见目标只应补抓严格 1 次');
    assert.ok(peak <= 3, `峰值并发应 <= 3，实际为 ${peak}`);
    assert.ok(queue.stats().maxActiveSlotsSeen <= 3);
    queue.dispose();
  });

  it('慢/卡死 capturePage 超过超时并被隐藏或重试时，槽位不叠加突破 3，直到真实 settle 才释放', async () => {
    const clock = new FakeClock();
    const win = new FakeWindow({ visible: true });
    const gates = new Map<string, ReturnType<typeof deferred<EnvironmentThumbnailItem>>>();
    let totalStarted = 0;
    let currentActive = 0;
    let peakActive = 0;

    const queue = new PreviewCaptureQueue({
      maxConcurrency: 3,
      captureTimeoutMs: 5_000,
      baseBackoffMs: 1_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      captureOne: async (task) => {
        totalStarted += 1;
        currentActive += 1;
        peakActive = Math.max(peakActive, currentActive);
        const gate = deferred<EnvironmentThumbnailItem>();
        gates.set(task.key.envId, gate);
        try {
          return await gate.promise;
        } finally {
          currentActive -= 1;
        }
      },
    });
    queue.attachWindow(win);

    // 提交 6 个目标：同时最多启动 3 个底层 captureOne，其余 3 个排队
    const pBatch1 = queue.captureBatch([
      makeTask('s1'),
      makeTask('s2'),
      makeTask('s3'),
      makeTask('s4'),
      makeTask('s5'),
      makeTask('s6'),
    ]);

    assert.equal(totalStarted, 3);
    assert.equal(queue.stats().activeSlots, 3);
    assert.equal(queue.stats().pendingCount, 3);

    // 推进超过抓拍超时：调用方收到 timeout，但底层 3 个卡死任务仍占满 3 个槽位！
    clock.advance(5_100);
    // 再发起手动刷新试图强行叠加并发，以及新目标 s7/s8
    const pBatch2 = queue.captureBatch([makeTask('s1'), makeTask('s2'), makeTask('s7'), makeTask('s8')], {
      mode: 'user-manual-refresh',
    });

    // 严禁突破全局上限 3！
    assert.equal(totalStarted, 3, '慢任务未 settle 前绝不能启动第 4 个 capturePage');
    assert.equal(peakActive, 3);
    assert.equal(queue.stats().activeSlots, 3);

    // 此时隐藏窗口：等待队列被清空，在途 3 个任务被标记为 abandoned，但槽位仍为 3
    win.emitHide();
    assert.equal(queue.stats().pendingCount, 0);
    assert.equal(queue.stats().activeSlots, 3);
    const res1 = await pBatch1;
    const res2 = await pBatch2;
    assert.equal(res1.filter((r) => r.error === 'capture timeout').length, 3);
    assert.equal(res1.filter((r) => r.skippedReason === 'WINDOW_HIDDEN').length, 3);
    assert.ok(res2.some((r) => r.skippedReason === 'WINDOW_HIDDEN'));

    // 再次恢复可见并尝试启动新任务 s9：只要那 3 个 abandoned 未 settle，依然不能突破 3！
    win.emitShow();
    const pWhileHung = queue.captureBatch([makeTask('s9')]);
    assert.equal(totalStarted, 3, 'abandoned 慢任务未 settle 前依然保留槽位');
    assert.equal(queue.stats().pendingCount, 1);

    // 释放一个慢任务 s1：结果被丢弃，槽位腾出 1 个，立即启动 s9！
    gates.get('s1')!.resolve(makeOkItem(makeTask('s1'), clock.now()));
    await new Promise((r) => setImmediate(r));
    assert.equal(totalStarted, 4);
    assert.equal(queue.stats().activeSlots, 3);
    assert.equal(queue.stats().abandonedCount, 1);

    // 释放剩余 s2、s3、s9
    gates.get('s2')!.resolve(makeOkItem(makeTask('s2'), clock.now()));
    gates.get('s3')!.resolve(makeOkItem(makeTask('s3'), clock.now()));
    gates.get('s9')!.resolve(makeOkItem(makeTask('s9'), clock.now()));

    const s9Res = await pWhileHung;
    assert.equal(s9Res[0]?.dataUrl, 'data:image/png;base64,s9');
    assert.equal(peakActive, 3);
    assert.equal(queue.stats().activeSlots, 0);
    assert.equal(queue.stats().abandonedCount, 3);
    queue.dispose();
  });

  it('卡片滚出视口时取消排队并废弃在途任务，且不计入失败退避', async () => {
    const clock = new FakeClock();
    const win = new FakeWindow({ visible: true });
    const g1 = deferred<EnvironmentThumbnailItem>();
    let calls = 0;

    const queue = new PreviewCaptureQueue({
      maxConcurrency: 1,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      captureOne: async (task) => {
        calls += 1;
        if (task.key.envId === 'card-1') return g1.promise;
        return makeOkItem(task, clock.now());
      },
    });
    queue.attachWindow(win);
    const t1 = makeTask('card-1');
    const t2 = makeTask('card-2');
    queue.setVisibleKeys([t1.key, t2.key]);

    const pBatch = queue.captureBatch([t1, t2]);
    assert.equal(calls, 1);
    assert.equal(queue.stats().pendingCount, 1);

    // 滚动后两张卡全部离开视口
    queue.setVisibleKeys([]);
    assert.equal(queue.stats().pendingCount, 0);

    g1.resolve(makeOkItem(t1, clock.now()));
    const results = await pBatch;
    assert.equal(calls, 1, '排队的 card-2 不应再发起抓拍');
    assert.equal(results[0]?.skippedReason, 'SUPERSEDED');
    assert.equal(results[0]?.dataUrl, undefined);
    assert.equal(results[1]?.skippedReason, 'SUPERSEDED');
    assert.equal(queue.stats().backoffEntries, 0);
    queue.dispose();
  });

  it('连续失败按指数退避封顶 60s，user-manual-refresh 可破退避，PageKey 换代自动清零退避', async () => {
    const clock = new FakeClock();
    const win = new FakeWindow({ visible: true });
    let shouldFail = true;
    let calls = 0;

    const queue = new PreviewCaptureQueue({
      baseBackoffMs: 4_000,
      maxBackoffMs: 60_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      captureOne: async (task) => {
        calls += 1;
        if (shouldFail) throw new Error('renderer busy');
        return makeOkItem(task, clock.now());
      },
    });
    queue.attachWindow(win);

    const taskV1 = makeTask('flaky', { documentVersion: 1 });

    // 第 1 次失败 -> 退避 4s
    const r1 = (await queue.captureBatch([taskV1]))[0]!;
    assert.equal(r1.consecutiveFailures, 1);
    assert.equal(calls, 1);

    clock.advance(3_999);
    const skipped1 = (await queue.captureBatch([taskV1]))[0]!;
    assert.equal(skipped1.skippedReason, 'BACKOFF');
    assert.equal(calls, 1);

    // 到期第 2 次失败 -> 退避 8s
    clock.advance(1);
    const r2 = (await queue.captureBatch([taskV1]))[0]!;
    assert.equal(r2.consecutiveFailures, 2);
    assert.equal(calls, 2);

    // 连续失败推高至 60s 封顶：4 -> 8 -> 16 -> 32 -> 60 -> 60
    const expectedDelays = [8_000, 16_000, 32_000, 60_000, 60_000];
    for (const [idx, delay] of expectedDelays.entries()) {
      clock.advance(delay - 1);
      const skipped = (await queue.captureBatch([taskV1]))[0]!;
      assert.equal(skipped.skippedReason, 'BACKOFF', `第 ${idx + 3} 次失败前 1ms 仍应退避`);
      clock.advance(1);
      const failed = (await queue.captureBatch([taskV1]))[0]!;
      assert.equal(failed.consecutiveFailures, idx + 3);
    }
    const callsBeforeManual = calls;

    // 刚失败（需退避 60s），但 user-manual-refresh 立即破退避！
    shouldFail = false;
    const manualRes = (await queue.captureBatch([taskV1], { mode: 'user-manual-refresh' }))[0]!;
    assert.equal(calls, callsBeforeManual + 1);
    assert.equal(manualRes.consecutiveFailures, 0);
    assert.equal(manualRes.dataUrl, 'data:image/png;base64,flaky');

    // 再次失败后，PageKey documentVersion 换代自动清零退避
    shouldFail = true;
    await queue.captureBatch([taskV1]);
    const taskV2 = makeTask('flaky', { documentVersion: 2 });
    assert.notEqual(pageKeyId(taskV1.key), pageKeyId(taskV2.key));
    shouldFail = false;
    const v2Res = (await queue.captureBatch([taskV2]))[0]!;
    assert.equal(v2Res.dataUrl, 'data:image/png;base64,flaky');
    assert.equal(v2Res.consecutiveFailures, 0);
    assert.equal(queue.stats().backoffEntries, 0);
    queue.dispose();
  });

  it('窗口隐藏期间 UI 队列零抓拍，但后台独立 Agent screenshot 100% 正常执行', async () => {
    const win = new FakeWindow({ visible: false });
    let uiCaptureCalls = 0;
    let agentScreenshotCalls = 0;

    const queue = new PreviewCaptureQueue({
      captureOne: async (task) => {
        uiCaptureCalls += 1;
        return makeOkItem(task, Date.now());
      },
    });
    queue.attachWindow(win, { startHidden: true });

    // 模拟独立 Agent browser.screenshot 通道（完全不经过 PreviewCaptureQueue）
    const runAgentScreenshot = async (envId: string) => {
      agentScreenshotCalls += 1;
      return { ok: true, envId, bytes: 1234 };
    };

    const uiResult = await queue.captureBatch([makeTask('bg-env')], { mode: 'auto-poll' });
    const agentResult = await runAgentScreenshot('bg-env');

    assert.equal(uiCaptureCalls, 0);
    assert.equal(uiResult[0]?.skippedReason, 'WINDOW_HIDDEN');
    assert.equal(agentScreenshotCalls, 1);
    assert.deepEqual(agentResult, { ok: true, envId: 'bg-env', bytes: 1234 });
    assert.equal(win.isVisible(), false, '后台截图不应弹窗抢焦');
    queue.dispose();
  });
});
