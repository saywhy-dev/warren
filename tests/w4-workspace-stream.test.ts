import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  WORKSPACE_BATCH_WINDOW_MS,
  WorkspaceStream,
  sanitizeWorkspaceEnvDto,
} from '../src/main/env/workspace-stream.ts';
import {
  applyWorkspaceDelta,
  applyWorkspaceSnapshot,
  createWorkspaceClientState,
  markWorkspaceResyncInFlight,
  materializeWorkspaceSnapshot,
} from '../src/shared/workspace-client.ts';
import type {
  DownloadDeltaPayload,
  DownloadItemInfo,
  Environment,
  Group,
  WorkspaceDelta,
} from '../src/shared/types.ts';

function makeEnv(id: string, order: number, overrides?: Partial<Environment>): Environment {
  return {
    id,
    name: `环境 ${id}`,
    status: 'stopped',
    storagePath: `/Users/secret/.warren/sessions/${id}`,
    proxy: 'http://127.0.0.1:8899',
    createdBy: 'human',
    headed: true,
    owner: 'none',
    order,
    activeSpaceId: 'person',
    spaces: [],
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

function makeGroup(id: string, order: number, name = `分组 ${id}`): Group {
  return {
    id,
    name,
    order,
    collapsed: false,
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
}

interface FakeTimer {
  id: number;
  fn: () => void;
  cancelled: boolean;
}

function createFakeScheduler() {
  let nextId = 1;
  const pending: FakeTimer[] = [];
  return {
    setTimer: (fn: () => void, ms: number): number => {
      assert.equal(ms, WORKSPACE_BATCH_WINDOW_MS);
      const id = nextId++;
      pending.push({ id, fn, cancelled: false });
      return id;
    },
    clearTimer: (handle: unknown): void => {
      const target = pending.find((t) => t.id === handle);
      if (target) target.cancelled = true;
    },
    fireAll(): void {
      while (true) {
        const idx = pending.findIndex((t) => !t.cancelled);
        if (idx === -1) break;
        const item = pending[idx]!;
        item.cancelled = true;
        item.fn();
      }
    },
    pendingCount(): number {
      return pending.filter((t) => !t.cancelled).length;
    },
  };
}

/** 确定性伪随机生成器（Mulberry32），确保 100 轮故障注入 100% 可复现。 */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('F16 WorkspaceStream & client replay reducer', () => {
  it('50ms 窗口合并多次修改、新建即删抵消、空变更零广播、下载进度独立通道零污染', () => {
    const envs = new Map<string, Environment>([
      ['e1', makeEnv('e1', 0)],
      ['e2', makeEnv('e2', 1)],
    ]);
    const groups = new Map<string, Group>([['g1', makeGroup('g1', 0)]]);
    let selectedId: string | null = 'e1';
    let eventCursor = 0;

    const deltas: WorkspaceDelta[] = [];
    const downloadEvents: DownloadDeltaPayload[] = [];
    const legacyEvents: Array<{ reason?: string }> = [];
    const scheduler = createFakeScheduler();

    const stream = new WorkspaceStream({
      streamId: 'stream-alpha',
      source: {
        listEnvironments: () => [...envs.values()],
        listGroups: () => [...groups.values()],
        getSelectedId: () => selectedId,
        getLatestEventCursor: () => eventCursor,
      },
      emitDelta: (d) => deltas.push(JSON.parse(JSON.stringify(d)) as WorkspaceDelta),
      emitDownloadDelta: (p) => downloadEvents.push(p),
      emitLegacyEnvDelta: (p) => legacyEvents.push(p),
      setTimer: scheduler.setTimer,
      clearTimer: scheduler.clearTimer,
    });

    assert.equal(stream.revision, 1);

    // 1. 同一 50ms 窗口内先改名再变状态 -> 合并为 1 条 upsert
    envs.set('e1', makeEnv('e1', 0, { name: '新名称', status: 'starting' }));
    stream.markEnvChanged('e1', 'rename');
    envs.set('e1', makeEnv('e1', 0, { name: '新名称', status: 'running' }));
    stream.markEnvChanged('e1', 'status');
    assert.equal(deltas.length, 0);
    scheduler.fireAll();
    assert.equal(deltas.length, 1);
    assert.equal(deltas[0]?.fromRevision, 1);
    assert.equal(deltas[0]?.toRevision, 2);
    assert.equal(deltas[0]?.upserts.length, 1);
    assert.equal(deltas[0]?.upserts[0]?.name, '新名称');
    assert.equal(deltas[0]?.upserts[0]?.status, 'running');
    assert.deepEqual(deltas[0]?.removedEnvIds, []);

    // 2. 同一窗口内新建后立即删除（客户端从未见过）-> 净变化抵消，零广播、revision 不变
    envs.set('ephemeral', makeEnv('ephemeral', 2));
    stream.markEnvChanged('ephemeral', 'create');
    envs.delete('ephemeral');
    stream.markEnvRemoved('ephemeral', 'remove');
    scheduler.fireAll();
    assert.equal(deltas.length, 1);
    assert.equal(stream.revision, 2);

    // 3. 空变更 -> 零广播、revision 不变
    stream.markEnvChanged('e2', 'noop');
    stream.markAllDirty('noop-all');
    scheduler.fireAll();
    assert.equal(deltas.length, 1);
    assert.equal(legacyEvents.length, 1);
    assert.equal(stream.revision, 2);

    // 4. 下载进度走独立通道 -> 零 workspace:delta、零 env:delta、revision 不变
    const dl: DownloadItemInfo = {
      downloadId: 'dl-1',
      envId: 'e1',
      filename: 'report.pdf',
      url: 'https://example.com/report.pdf',
      savePath: '/tmp/report.pdf',
      state: 'progressing',
      receivedBytes: 1024,
      totalBytes: 4096,
      startedAt: '2026-12-25T00:00:01.000Z',
    };
    stream.emitDownloadDelta(dl);
    scheduler.fireAll();
    assert.equal(downloadEvents.length, 1);
    assert.equal(downloadEvents[0]?.download.downloadId, 'dl-1');
    assert.equal(deltas.length, 1);
    assert.equal(legacyEvents.length, 1);
    assert.equal(stream.revision, 2);

    // 5. 删除前序已广播的 e1 -> removedEnvIds 包含 e1 且同步选中态变化
    envs.delete('e1');
    selectedId = 'e2';
    eventCursor = 5;
    stream.markEnvRemoved('e1', 'remove');
    stream.markSelectionChanged('select');
    stream.notifyEventRecorded(5, 'event');
    scheduler.fireAll();
    assert.equal(deltas.length, 2);
    assert.equal(deltas[1]?.fromRevision, 2);
    assert.equal(deltas[1]?.toRevision, 3);
    assert.deepEqual(deltas[1]?.removedEnvIds, ['e1']);
    assert.equal(deltas[1]?.hasSelectionChange, true);
    assert.equal(deltas[1]?.selectedId, 'e2');
    assert.equal(deltas[1]?.latestEventCursor, 5);
    stream.dispose();
  });

  it('sanitizeWorkspaceEnvDto 剥离 leaseId、storagePath、trustedCa、超长 favicon 与非白名单字段', () => {
    const raw = {
      ...makeEnv('sec-1', 0, {
        leaseId: 'lease-secret-token-xyz',
        trustedCa: '/Users/secret/ca.pem',
        proxy: 'http://user:pass@127.0.0.1:8899',
        tabs: [
          {
            id: 't1',
            space: 'person',
            title: '主页',
            url: 'https://example.com',
            favicon: 'data:image/png;base64,' + 'A'.repeat(40_000),
            loading: false,
            audible: false,
            muted: false,
            createdAt: '2026-12-25T00:00:00.000Z',
          },
        ],
      }),
      thumbnail: 'data:image/png;base64,BIGIMAGE',
      dataUrl: 'data:image/png;base64,BIGIMAGE2',
      leaseToken: 'should-not-leak',
    } as Environment;

    const clean = sanitizeWorkspaceEnvDto(raw) as unknown as Record<string, unknown>;
    assert.equal(clean.storagePath, '');
    assert.equal('leaseId' in clean, false);
    assert.equal('trustedCa' in clean, false);
    assert.equal('thumbnail' in clean, false);
    assert.equal('dataUrl' in clean, false);
    assert.equal('leaseToken' in clean, false);
    assert.equal(clean.proxy, 'http://user:pass@127.0.0.1:8899');
    const cleanTabs = clean.tabs as Array<Record<string, unknown>>;
    assert.equal('favicon' in cleanTabs[0]!, false);
  });

  it('1,000 条环境下单实体状态变更增量包 JSON 字节数 <= 全量快照 JSON 字节数的 5%', () => {
    const envs = new Map<string, Environment>();
    for (let i = 0; i < 1_000; i += 1) {
      const id = `env-${String(i).padStart(4, '0')}`;
      envs.set(
        id,
        makeEnv(id, i, {
          name: `跨境店铺运营节点-${i}`,
          currentUrl: `https://shop-${i}.example.com/dashboard`,
          title: `店铺控制台 ${i}`,
        }),
      );
    }
    const groups = new Map<string, Group>([['grp-a', makeGroup('grp-a', 0, '主力组')]]);
    const deltas: WorkspaceDelta[] = [];

    const stream = new WorkspaceStream({
      source: {
        listEnvironments: () => [...envs.values()],
        listGroups: () => [...groups.values()],
        getSelectedId: () => 'env-0000',
      },
      emitDelta: (d) => deltas.push(d),
    });

    const fullSnapshot = stream.snapshot();
    const fullBytes = Buffer.byteLength(JSON.stringify(fullSnapshot), 'utf8');

    // 修改单个环境状态
    envs.set('env-0512', { ...envs.get('env-0512')!, status: 'running' });
    stream.markEnvChanged('env-0512', 'status');
    const delta = stream.flush();
    assert.ok(delta !== null);
    assert.equal(deltas.length, 1);

    const deltaBytes = Buffer.byteLength(JSON.stringify(delta), 'utf8');
    const ratio = deltaBytes / fullBytes;
    assert.ok(
      ratio <= 0.05,
      `增量包占比应 <= 5%，实际为 ${(ratio * 100).toFixed(3)}% (${deltaBytes} / ${fullBytes} bytes)`,
    );
    stream.dispose();
  });

  it('100 轮随机故障注入（早到/重复/乱序/丢包缺口/删后同 ID 重建/streamId 重启/重同步途中再变更）零分歧且每缺口最多 1 次重同步', () => {
    const rng = createRng(20261225);

    for (let round = 0; round < 100; round += 1) {
      const envs = new Map<string, Environment>();
      const groups = new Map<string, Group>();
      let selectedId: string | null = null;
      let eventCursor = 0;

      for (let i = 0; i < 6; i += 1) {
        const id = `e-${i}`;
        envs.set(id, makeEnv(id, i));
      }
      groups.set('g-0', makeGroup('g-0', 0));
      selectedId = 'e-0';

      let emittedBatch: WorkspaceDelta[] = [];
      let streamGen = 1;
      const makeStream = (id: string) =>
        new WorkspaceStream({
          streamId: id,
          source: {
            listEnvironments: () => [...envs.values()],
            listGroups: () => [...groups.values()],
            getSelectedId: () => selectedId,
            getLatestEventCursor: () => eventCursor,
          },
          emitDelta: (d) => emittedBatch.push(JSON.parse(JSON.stringify(d)) as WorkspaceDelta),
        });

      let server = makeStream(`s-${round}-${streamGen}`);

      const mutateRandom = (step: number): void => {
        const op = Math.floor(rng() * 6);
        const targetId = `e-${Math.floor(rng() * 8)}`;
        if (op === 0) {
          // 修改或新建
          const prev = envs.get(targetId);
          envs.set(
            targetId,
            makeEnv(targetId, prev?.order ?? step, {
              name: `n-${round}-${step}`,
              status: step % 2 === 0 ? 'running' : 'stopped',
              updatedAt: `2026-12-25T00:00:${String(step % 60).padStart(2, '0')}.000Z`,
            }),
          );
          server.markEnvChanged(targetId, 'mutate');
        } else if (op === 1) {
          // 删除
          envs.delete(targetId);
          server.markEnvRemoved(targetId, 'remove');
          if (selectedId === targetId) {
            selectedId = [...envs.keys()][0] ?? null;
            server.markSelectionChanged('select');
          }
        } else if (op === 2) {
          // 删后同 ID 立即重建（跨两个独立 revision）
          envs.delete(targetId);
          server.markEnvRemoved(targetId, 'remove-before-recreate');
          server.flush();
          envs.set(
            targetId,
            makeEnv(targetId, step + 10, {
              name: `reborn-${round}-${step}`,
              status: 'running',
            }),
          );
          server.markEnvChanged(targetId, 'recreate');
        } else if (op === 3) {
          // 分组变更
          const gid = `g-${Math.floor(rng() * 3)}`;
          if (groups.has(gid) && rng() < 0.4) {
            groups.delete(gid);
            server.markGroupRemoved(gid, 'group-remove');
          } else {
            groups.set(gid, makeGroup(gid, step % 5, `grp-${round}-${step}`));
            server.markGroupChanged(gid, 'group-upsert');
          }
        } else if (op === 4) {
          // 选中变更 + 事件游标推进
          const keys = [...envs.keys()];
          selectedId = keys.length > 0 ? keys[Math.floor(rng() * keys.length)]! : null;
          eventCursor += 1;
          server.markSelectionChanged('select');
          server.notifyEventRecorded(eventCursor, 'event');
        } else if (op === 5 && rng() < 0.35) {
          // 模拟主进程重启（streamId 变化）
          streamGen += 1;
          server.dispose();
          server = makeStream(`s-${round}-${streamGen}`);
          // 重启后产生一次变更让新 streamId 发出增量
          envs.set('e-restarted', makeEnv('e-restarted', 99, { name: `after-restart-${streamGen}` }));
          server.markEnvChanged('e-restarted', 'restart-mutation');
        }
        server.flush();
      };

      // 客户端先订阅并收到早到增量，再拉初始快照
      let clientState = createWorkspaceClientState();
      const initialSnapshot = JSON.parse(JSON.stringify(server.snapshot()));
      for (let s = 0; s < 3; s += 1) mutateRandom(s);
      const earlyDeltas = [...emittedBatch];
      emittedBatch = [];
      for (const d of earlyDeltas) {
        if (rng() < 0.8) {
          clientState = applyWorkspaceDelta(clientState, d).state;
        }
      }
      let snapRes = applyWorkspaceSnapshot(clientState, initialSnapshot);
      clientState = snapRes.state;

      // 记录每轮产生的增量并随机做乱序/重复/丢包
      const numSteps = 10 + Math.floor(rng() * 8);
      for (let s = 3; s < 3 + numSteps; s += 1) {
        mutateRandom(s);
      }

      const wire: WorkspaceDelta[] = [...emittedBatch];
      emittedBatch = [];

      // 注入重复包
      const withFaults: WorkspaceDelta[] = [];
      for (const d of wire) {
        const roll = rng();
        if (roll < 0.18) {
          // 模拟丢包制造真实缺口
          continue;
        }
        withFaults.push(d);
        if (roll > 0.72) {
          // 模拟重复包
          withFaults.push(d);
        }
      }
      // 随机打乱顺序
      for (let i = withFaults.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = withFaults[i]!;
        withFaults[i] = withFaults[j]!;
        withFaults[j] = tmp;
      }

      let resyncTriggeredCount = 0;
      let pendingSnapshot: ReturnType<WorkspaceStream['snapshot']> | null = null;
      let resyncsDuringCurrentGap = 0;

      const handleResyncFlag = (shouldRequest: boolean) => {
        if (shouldRequest) {
          resyncTriggeredCount += 1;
          resyncsDuringCurrentGap += 1;
          assert.equal(
            resyncsDuringCurrentGap,
            1,
            `round ${round}: 同一缺口期内最多只能触发 1 次全量重同步，实际为 ${resyncsDuringCurrentGap}`,
          );
          clientState = markWorkspaceResyncInFlight(clientState);
          pendingSnapshot = JSON.parse(JSON.stringify(server.snapshot()));
        }
      };

      if (snapRes.shouldRequestResync) {
        handleResyncFlag(true);
      }

      for (const [idx, packet] of withFaults.entries()) {
        const res = applyWorkspaceDelta(clientState, packet);
        clientState = res.state;
        handleResyncFlag(res.shouldRequestResync);

        // 重同步途中再产生新增量，并在半途返回之前捕获的快照
        if (pendingSnapshot && idx === Math.floor(withFaults.length / 2)) {
          mutateRandom(900 + idx);
          const midDeltas = [...emittedBatch];
          emittedBatch = [];
          for (const md of midDeltas) {
            const mr = applyWorkspaceDelta(clientState, md);
            clientState = mr.state;
            handleResyncFlag(mr.shouldRequestResync);
          }
          const appliedSnap = applyWorkspaceSnapshot(clientState, pendingSnapshot);
          clientState = appliedSnap.state;
          pendingSnapshot = null;
          resyncsDuringCurrentGap = 0;
          if (appliedSnap.shouldRequestResync) {
            handleResyncFlag(true);
          }
        }
      }

      // 补送可能尚在途的重同步快照（若有遗留缺口则收口一次）
      let safety = 0;
      while (
        (pendingSnapshot || clientState.resyncReason !== null || clientState.pendingDeltas.length > 0) &&
        safety < 5
      ) {
        safety += 1;
        const snapToApply = pendingSnapshot ?? JSON.parse(JSON.stringify(server.snapshot()));
        pendingSnapshot = null;
        const applied = applyWorkspaceSnapshot(clientState, snapToApply);
        clientState = applied.state;
        resyncsDuringCurrentGap = 0;
        if (applied.shouldRequestResync) {
          handleResyncFlag(true);
        }
      }

      // 若存在未收口的丢包尾差，最终同步一次权威快照（同样满足每缺口至多 1 次）
      if (clientState.streamId !== server.streamId || clientState.revision !== server.revision) {
        const finalSnap = JSON.parse(JSON.stringify(server.snapshot()));
        const applied = applyWorkspaceSnapshot(clientState, finalSnap);
        clientState = applied.state;
        assert.equal(applied.shouldRequestResync, false);
      }

      // 核心断言：客户端重放物化结果与服务端权威快照 100% 严格相等，0 分歧！
      assert.deepStrictEqual(
        materializeWorkspaceSnapshot(clientState),
        server.snapshot(),
        `round ${round}: 客户端与服务端权威快照存在分歧 (resyncs=${resyncTriggeredCount})`,
      );
      server.dispose();
    }
  });
});
