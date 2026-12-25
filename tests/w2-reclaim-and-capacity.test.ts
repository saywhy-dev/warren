import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pickReclaimCandidates,
  reclaimDecision,
  tabReclaimDecision,
  type ProtectionReason,
  type ReclaimFacts,
  type ReclaimTrigger,
  type TabReclaimFacts,
} from '../src/main/domain/reclaim-policy.ts';
import { CapacityBlockedError, CapacityLedger } from '../src/main/env/capacity-ledger.ts';

function makeFacts(overrides: Partial<ReclaimFacts> = {}): ReclaimFacts {
  return {
    envId: 'env-a',
    phase: 'ready',
    lastActiveMonoMs: 1000,
    idleThresholdMs: 60_000,
    isSelected: false,
    isPinned: false,
    hasActiveLease: false,
    hasManagedSession: false,
    inFlightCommands: 0,
    isAudible: false,
    isAnyActiveTabLoading: false,
    hasActiveNetSession: false,
    dirtyTabStates: ['clean'],
    ...overrides,
  };
}

function makeTabFacts(overrides: Partial<TabReclaimFacts> = {}): TabReclaimFacts {
  return {
    envId: 'env-a',
    tabId: 'tab-1',
    envPhase: 'ready',
    isActiveTab: false,
    isVisibleInUi: false,
    hasActiveLease: false,
    hasManagedSession: false,
    inFlightCommands: 0,
    isAudible: false,
    isLoading: false,
    hasActiveNetSession: false,
    editDirtiness: 'clean',
    lastActiveMonoMs: 1000,
    idleThresholdMs: 60_000,
    ...overrides,
  };
}

const ALL_TRIGGERS: readonly ReclaimTrigger[] = ['idle', 'lru', 'memory-pressure', 'manual-bulk'];

test('F07 12 类 ProtectionReason × 4 类环境触发器全矩阵拦截', () => {
  const cases: ReadonlyArray<{ reason: ProtectionReason; patch: Partial<ReclaimFacts> }> = [
    { reason: 'selected-in-ui', patch: { isSelected: true } },
    { reason: 'pinned', patch: { isPinned: true } },
    { reason: 'active-lease', patch: { hasActiveLease: true } },
    { reason: 'managed-session', patch: { hasManagedSession: true } },
    { reason: 'in-flight-command', patch: { inFlightCommands: 2 } },
    { reason: 'audio-audible', patch: { isAudible: true } },
    { reason: 'page-loading', patch: { isAnyActiveTabLoading: true } },
    { reason: 'network-recording-or-mock', patch: { hasActiveNetSession: true } },
    { reason: 'unsaved-edit-dirty', patch: { dirtyTabStates: ['clean', 'edited'] } },
    { reason: 'unsaved-edit-unknown', patch: { dirtyTabStates: ['unknown'] } },
    { reason: 'lifecycle-transitioning', patch: { phase: 'starting' } },
    { reason: 'missing-activity-baseline', patch: { lastActiveMonoMs: null } },
  ];

  assert.equal(cases.length, 12);
  for (const { reason, patch } of cases) {
    for (const trigger of ALL_TRIGGERS) {
      const decision = reclaimDecision(makeFacts(patch), trigger, 120_000);
      assert.equal(decision.allowed, false, `${reason} under ${trigger} must be blocked`);
      assert.ok(decision.reasons.includes(reason), `${reason} missing under ${trigger}: ${decision.reasons}`);
    }
  }
});

test('F07 多保护原因不短路汇总且缺失/NaN 活跃基准绝不按纪元 0 起算', () => {
  const multi = reclaimDecision(
    makeFacts({
      phase: 'hibernating',
      isSelected: true,
      isPinned: true,
      hasActiveLease: true,
      dirtyTabStates: ['edited', 'unknown'],
      lastActiveMonoMs: Number.NaN,
    }),
    'idle',
    10_000,
  );
  assert.equal(multi.allowed, false);
  assert.deepEqual(
    [...multi.reasons].sort(),
    [
      'active-lease',
      'lifecycle-transitioning',
      'missing-activity-baseline',
      'pinned',
      'selected-in-ui',
      'unsaved-edit-dirty',
      'unsaved-edit-unknown',
    ].sort(),
  );

  // 刚启动缺少单调基准时，即便 nowMonoMs 很大也绝不误杀
  const nanCheck = reclaimDecision(makeFacts({ lastActiveMonoMs: Number.POSITIVE_INFINITY }), 'idle', 999_999);
  assert.equal(nanCheck.allowed, false);
  assert.deepEqual(nanCheck.reasons, ['missing-activity-baseline']);

  // idleThresholdMs <= 0 关闭 idle 触发，但不影响 lru / memory-pressure / manual-bulk
  assert.deepEqual(reclaimDecision(makeFacts({ idleThresholdMs: 0 }), 'idle', 999_999), {
    allowed: false,
    reasons: [],
  });
  assert.deepEqual(reclaimDecision(makeFacts({ idleThresholdMs: 0 }), 'lru', 999_999), {
    allowed: true,
    reasons: [],
  });

  // 精准边界：59_999ms 禁止，60_000ms 允许
  assert.deepEqual(reclaimDecision(makeFacts({ lastActiveMonoMs: 12_000, idleThresholdMs: 60_000 }), 'idle', 71_999), {
    allowed: false,
    reasons: [],
  });
  assert.deepEqual(reclaimDecision(makeFacts({ lastActiveMonoMs: 12_000, idleThresholdMs: 60_000 }), 'idle', 72_000), {
    allowed: true,
    reasons: [],
  });
});

test('F07 tabReclaimDecision 与 pickReclaimCandidates 稳定排序', () => {
  assert.deepEqual(tabReclaimDecision(makeTabFacts(), 70_000), { allowed: true, reasons: [] });
  assert.equal(tabReclaimDecision(makeTabFacts({ isActiveTab: true }), 70_000).allowed, false);
  assert.equal(tabReclaimDecision(makeTabFacts({ isVisibleInUi: true }), 70_000).allowed, false);
  assert.equal(tabReclaimDecision(makeTabFacts({ isEnvPinned: true }), 70_000).reasons[0], 'pinned');
  assert.equal(tabReclaimDecision(makeTabFacts({ hasManagedSession: true }), 70_000).reasons[0], 'managed-session');
  assert.equal(tabReclaimDecision(makeTabFacts({ editDirtiness: 'edited' }), 70_000).reasons[0], 'unsaved-edit-dirty');
  assert.equal(
    tabReclaimDecision(makeTabFacts({ editDirtiness: 'unknown' }), 70_000).reasons[0],
    'unsaved-edit-unknown',
  );
  assert.equal(
    tabReclaimDecision(makeTabFacts({ lastActiveMonoMs: null }), 70_000).reasons[0],
    'missing-activity-baseline',
  );
  assert.deepEqual(tabReclaimDecision(makeTabFacts({ lastActiveMonoMs: 50_000, idleThresholdMs: 60_000 }), 70_000), {
    allowed: false,
    reasons: [],
  });

  const sorted = pickReclaimCandidates(
    [
      makeFacts({ envId: 'c', lastActiveMonoMs: 2000 }),
      makeFacts({ envId: 'b', lastActiveMonoMs: 1000 }),
      makeFacts({ envId: 'blocked', lastActiveMonoMs: 100, isPinned: true }),
      makeFacts({ envId: 'a', lastActiveMonoMs: 1000 }),
      makeFacts({ envId: 'd', lastActiveMonoMs: 3000 }),
    ],
    'lru',
    100_000,
    2,
  );
  assert.deepEqual(
    sorted.map((item) => item.envId),
    ['a', 'b'],
  );
  assert.deepEqual(pickReclaimCandidates([makeFacts()], 'lru', 100_000, 0), []);
});

test('F05 并发上限 2 启 4：先预留后加载，不突破不变量且同 ID 可复用', async () => {
  const max = 2;
  const residentReady = new Set<string>();
  const runIds = new Map<string, string>();
  let peak = 0;

  const ledger = new CapacityLedger({
    maxRunning: max,
    defaultWaitTimeoutMs: 1000,
    evictOne: () => {
      for (const id of residentReady) {
        const rid = runIds.get(id)!;
        if (ledger.beginExit(id, rid, 'hibernating') && ledger.releaseSlot(id, rid, 'dormant')) {
          residentReady.delete(id);
          runIds.delete(id);
          return true;
        }
      }
      return false;
    },
  });

  const checkInvariant = () => {
    const snap = ledger.snapshot();
    const total = snap.reserved + snap.resident;
    peak = Math.max(peak, total);
    assert.ok(total <= max, `invariant violated: reserved=${snap.reserved} resident=${snap.resident} max=${max}`);
  };

  const pA = ledger.acquireSlot('a', 'start');
  const pB = ledger.acquireSlot('b', 'start');
  const pC = ledger.acquireSlot('c', 'start');
  const pD = ledger.acquireSlot('d', 'start');

  const leaseA = await pA;
  const leaseB = await pB;
  runIds.set('a', leaseA.runId);
  runIds.set('b', leaseB.runId);
  checkInvariant();
  assert.equal(ledger.snapshot().reserved, 2);

  // 同 ID 并发重入不占双槽
  const reusedA = await ledger.acquireSlot('a', 'start');
  assert.equal(reusedA.reused, true);
  assert.equal(reusedA.runId, leaseA.runId);
  checkInvariant();

  // 晋升 a、b 为 resident，等待中的 c、d 通过回收立即获槽
  ledger.promoteToResident('a', leaseA.runId);
  residentReady.add('a');
  ledger.promoteToResident('b', leaseB.runId);
  residentReady.add('b');

  const leaseC = await pC;
  const leaseD = await pD;
  checkInvariant();
  ledger.promoteToResident('c', leaseC.runId);
  ledger.promoteToResident('d', leaseD.runId);
  checkInvariant();

  assert.equal(peak, 2);
  assert.equal(ledger.snapshot().reserved, 0);
  assert.equal(ledger.snapshot().resident, 2);
  assert.equal(ledger.snapshot().queued, 0);
});

test('F05 旧代 runId 迟到 finally 绝不能误释放新代槽位，退出中环境不可同步复用', async () => {
  const ledger = new CapacityLedger({ maxRunning: 2 });

  const oldLease = await ledger.acquireSlot('alpha', 'start');
  assert.equal(ledger.beginExit('alpha', oldLease.runId, 'hibernating'), true);

  // 退出中同步重入必须拒绝
  const syncWhileExiting = ledger.tryAcquireSlotSync('alpha', 'wake');
  assert.equal(syncWhileExiting.ok, false);
  assert.equal(syncWhileExiting.error.code, 'CAPACITY_BLOCKED');

  // 异步重入排队等待退出释放后获得新代际 runId（期间运行阶段仍真实反映 hibernating）
  const wakePromise = ledger.acquireSlot('alpha', 'wake');
  assert.equal(ledger.phaseOf('alpha'), 'hibernating');
  assert.equal(ledger.snapshot().queued, 1);
  assert.equal(ledger.releaseSlot('alpha', oldLease.runId, 'dormant'), true);
  assert.equal(ledger.releaseSlot('alpha', oldLease.runId, 'dormant'), false, 'releaseSlot 必须幂等');

  const newLease = await wakePromise;
  assert.notEqual(newLease.runId, oldLease.runId);
  assert.equal(ledger.promoteToResident('alpha', oldLease.runId), false, '旧代不得晋升新代');
  assert.equal(ledger.beginExit('alpha', oldLease.runId, 'stopping'), false, '旧代不得开始退出新代');
  assert.equal(ledger.releaseSlot('alpha', oldLease.runId, 'failed'), false, '旧代迟到 finally 不得释放新代');
  assert.equal(ledger.activeRunIdOf('alpha'), newLease.runId);
  assert.equal(ledger.promoteToResident('alpha', newLease.runId), true);
  assert.equal(ledger.phaseOf('alpha'), 'ready');
});

test('F05 全受保护满槽立即报 CAPACITY_BLOCKED，AbortSignal/超时取消零漏槽', async () => {
  const ledger = new CapacityLedger({
    maxRunning: 2,
    defaultWaitTimeoutMs: 2_000,
    evictOne: () => false,
    getProtectedReasons: () => ({ pinned: 2 }),
  });

  const a = await ledger.acquireSlot('a', 'start');
  const b = await ledger.acquireSlot('b', 'start');
  ledger.promoteToResident('a', a.runId);
  ledger.promoteToResident('b', b.runId);

  const startedAt = Date.now();
  await assert.rejects(
    () => ledger.acquireSlot('c', 'start'),
    (error: unknown) => {
      assert.ok(error instanceof CapacityBlockedError);
      assert.equal(error.code, 'CAPACITY_BLOCKED');
      assert.equal(error.details.max, 2);
      assert.equal(error.details.reserved, 0);
      assert.equal(error.details.resident, 2);
      assert.deepEqual(error.details.protectedReasons, { pinned: 2 });
      assert.equal(error.details.overCapacityProtected, false);
      assert.equal(error.details.reason, 'protected');
      return true;
    },
  );
  assert.ok(Date.now() - startedAt < 200, '无可预期腾位时不得死等超时');

  // 预留满时验证 AbortSignal 与 waitTimeoutMs
  const waitLedger = new CapacityLedger({ maxRunning: 1, defaultWaitTimeoutMs: 500 });
  const r1 = await waitLedger.acquireSlot('x', 'start');
  const controller = new AbortController();
  const abortedP = waitLedger.acquireSlot('y', 'start', { signal: controller.signal, waitTimeoutMs: 500 });
  controller.abort();
  await assert.rejects(
    abortedP,
    (err: unknown) => err instanceof CapacityBlockedError && err.details.reason === 'aborted',
  );

  await assert.rejects(
    () => waitLedger.acquireSlot('z', 'start', { waitTimeoutMs: 25 }),
    (err: unknown) => err instanceof CapacityBlockedError && err.details.reason === 'wait-timeout',
  );
  assert.equal(waitLedger.snapshot().queued, 0);
  waitLedger.releaseSlot('x', r1.runId, 'failed', { stage: 'session', reason: 'boom' });
  assert.equal(waitLedger.snapshot().reserved, 0);
  assert.equal(waitLedger.phaseOf('x'), 'failed');
});

test('F05 动态降额 4→2：先取消排队者并触发回收，受保护超额期间冻结新准入直至回落 <= 2', async () => {
  const ledger = new CapacityLedger({ maxRunning: 4, defaultWaitTimeoutMs: 1000 });
  const leases = await Promise.all([
    ledger.acquireSlot('a', 'start'),
    ledger.acquireSlot('b', 'start'),
    ledger.acquireSlot('c', 'start'),
    ledger.acquireSlot('d', 'start'),
  ]);
  for (const lease of leases) ledger.promoteToResident(lease.envId, lease.runId);

  const queuedWaiter = ledger.acquireSlot('e', 'start');
  let reportedExcess = 0;
  ledger.setMaxRunning(2, (excess) => {
    reportedExcess = excess;
    // 模拟仅能回收 1 个，其余 3 个受保护
    ledger.releaseSlot('d', leases[3].runId, 'dormant');
  });

  assert.equal(reportedExcess, 2);
  assert.equal(ledger.overCapacityProtected, true);
  await assert.rejects(
    queuedWaiter,
    (err: unknown) => err instanceof CapacityBlockedError && err.details.reason === 'over-capacity-protected',
  );

  // 仍在 3 > 2，保持冻结并拒绝新准入
  assert.equal(ledger.tryAcquireSlotSync('f', 'start').ok, false);

  // 回落到 2 === 2 时解除 overCapacityProtected，与稳态 2/2 行为一致
  ledger.releaseSlot('c', leases[2].runId, 'dormant');
  assert.equal(ledger.overCapacityProtected, false);

  // 2/2 且无回收回调时拒绝原因为 protected（非 over-capacity-protected）
  await assert.rejects(
    () => ledger.acquireSlot('f', 'start'),
    (err: unknown) => err instanceof CapacityBlockedError && err.details.reason === 'protected',
  );

  // 2/2 下可通过正常 LRU 回收未受保护项完成准入
  const next = ledger.tryAcquireSlotSync('f', 'start', () => ledger.releaseSlot('b', leases[1].runId, 'dormant'));
  assert.equal(next.ok, true);
  assert.equal(ledger.snapshot().reserved + ledger.snapshot().resident, 2);
});

test('F05 async evictOne 期间有槽位晋升时自动重试，且支持 unlimited (maxRunning = 0)', async () => {
  let evictCalls = 0;
  let leaseA!: { envId: string; runId: string };
  const ledger = new CapacityLedger({
    maxRunning: 1,
    evictOne: async () => {
      evictCalls += 1;
      if (evictCalls === 1) {
        // 第 1 次检查时 a 刚完成晋升，尚未被回收
        queueMicrotask(() => ledger.promoteToResident('a', leaseA.runId));
        await Promise.resolve();
        await Promise.resolve();
        return false;
      }
      return ledger.releaseSlot('a', leaseA.runId, 'dormant');
    },
  });
  leaseA = await ledger.acquireSlot('a', 'start');
  const leaseB = await ledger.acquireSlot('b', 'start');
  assert.equal(leaseB.envId, 'b');
  assert.equal(evictCalls, 2);
  assert.equal(ledger.snapshot().reserved + ledger.snapshot().resident, 1);

  const unlimited = new CapacityLedger({ maxRunning: 0 });
  const u1 = await unlimited.acquireSlot('u1', 'start');
  const u2 = await unlimited.acquireSlot('u2', 'wake');
  const u3 = await unlimited.acquireSlot('u3', 'start');
  assert.equal(unlimited.snapshot().reserved, 3);
  unlimited.promoteToResident('u1', u1.runId);
  assert.equal(unlimited.snapshot().reserved, 2);
  assert.equal(unlimited.snapshot().resident, 1);
  unlimited.releaseSlot('u2', u2.runId, 'stopped');
  unlimited.releaseSlot('u3', u3.runId, 'failed');
  unlimited.releaseSlot('u1', u1.runId, 'removed');
  assert.equal(unlimited.phaseOf('u1'), 'stopped');
});

test('F05 100 轮随机交错并发调度压力测试：每步守住容量不变量且收尾 reserved === 0', async () => {
  // 确定性伪随机生成器，确保失败可复现
  let seed = 0x20261225;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  const envIds = ['e1', 'e2', 'e3', 'e4', 'e5'];

  for (let round = 0; round < 100; round += 1) {
    const initialMax = 1 + Math.floor(rand() * 3); // 1..3
    let currentMax = initialMax;
    const pinned = new Set<string>();
    const activeRuns = new Map<string, { runId: string; resident: boolean }>();
    const staleRuns: Array<{ envId: string; runId: string }> = [];
    let droppedOverCapacity = false;

    const ledger = new CapacityLedger({
      maxRunning: initialMax,
      defaultWaitTimeoutMs: 50,
      evictOne: async () => {
        await Promise.resolve();
        for (const [id, info] of activeRuns.entries()) {
          if (info.resident && !pinned.has(id)) {
            if (ledger.releaseSlot(id, info.runId, 'dormant')) {
              staleRuns.push({ envId: id, runId: info.runId });
              activeRuns.delete(id);
              return true;
            }
          }
        }
        return false;
      },
      getProtectedReasons: () => ({ pinned: pinned.size }),
    });

    const assertStepInvariant = () => {
      const snap = ledger.snapshot();
      const total = snap.reserved + snap.resident;
      if (droppedOverCapacity && total <= currentMax) {
        droppedOverCapacity = false;
      }
      if (!droppedOverCapacity && !snap.overCapacityProtected) {
        assert.ok(total <= currentMax, `round ${round}: total ${total} > max ${currentMax}`);
      }
    };

    const pending: Array<Promise<unknown>> = [];
    for (let step = 0; step < 18; step += 1) {
      const roll = rand();
      const id = envIds[Math.floor(rand() * envIds.length)];

      if (roll < 0.38) {
        const kind = rand() < 0.5 ? 'start' : 'wake';
        const controller = new AbortController();
        const task = ledger
          .acquireSlot(id, kind, { signal: controller.signal, waitTimeoutMs: 25 })
          .then((lease) => {
            if (!lease.reused) {
              activeRuns.set(lease.envId, { runId: lease.runId, resident: false });
            }
            assertStepInvariant();
          })
          .catch((error: unknown) => {
            assert.ok(error instanceof CapacityBlockedError);
          });
        pending.push(task);
        if (rand() < 0.25) controller.abort();
      } else if (roll < 0.58) {
        const info = activeRuns.get(id);
        if (info && !info.resident) {
          if (ledger.promoteToResident(id, info.runId)) {
            info.resident = true;
          }
        }
        assertStepInvariant();
      } else if (roll < 0.72) {
        const info = activeRuns.get(id);
        if (info) {
          ledger.releaseSlot(id, info.runId, rand() < 0.5 ? 'stopped' : 'failed');
          staleRuns.push({ envId: id, runId: info.runId });
          activeRuns.delete(id);
        }
        assertStepInvariant();
      } else if (roll < 0.84) {
        if (pinned.has(id)) pinned.delete(id);
        else pinned.add(id);
      } else if (roll < 0.94 && staleRuns.length > 0) {
        const stale = staleRuns[Math.floor(rand() * staleRuns.length)];
        const released = ledger.releaseSlot(stale.envId, stale.runId, 'failed');
        assert.equal(released, false, `round ${round}: stale runId must never release active slot`);
        assertStepInvariant();
      } else {
        const nextMax = 1 + Math.floor(rand() * 3);
        currentMax = nextMax;
        ledger.setMaxRunning(nextMax, () => {
          for (const [eid, info] of [...activeRuns.entries()]) {
            if (activeRuns.size <= nextMax) break;
            if (!pinned.has(eid) && info.resident) {
              if (ledger.releaseSlot(eid, info.runId, 'dormant')) {
                staleRuns.push({ envId: eid, runId: info.runId });
                activeRuns.delete(eid);
              }
            }
          }
        });
        droppedOverCapacity = ledger.overCapacityProtected;
        assertStepInvariant();
      }
    }

    await Promise.allSettled(pending);

    // 全部已获预留的任务最终收敛为 resident 或释放，确保稳态 reserved === 0、queued === 0
    for (const [id, info] of [...activeRuns.entries()]) {
      if (!info.resident) {
        if (rand() < 0.6) {
          if (ledger.promoteToResident(id, info.runId)) info.resident = true;
        } else if (ledger.releaseSlot(id, info.runId, 'failed')) {
          activeRuns.delete(id);
        }
      }
    }
    const endSnap = ledger.snapshot();
    assert.equal(endSnap.reserved, 0, `round ${round}: reserved must be 0 at end`);
    assert.equal(endSnap.queued, 0, `round ${round}: queued must be 0 at end`);
    if (!endSnap.overCapacityProtected) {
      assert.ok(endSnap.resident <= currentMax, `round ${round}: resident ${endSnap.resident} > max ${currentMax}`);
    }
  }
});
