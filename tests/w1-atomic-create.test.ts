import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EnvLifecycle } from '../src/main/env/lifecycle.ts';
import { closeDatabases, openDatabase } from '../src/main/db.ts';
import { envRpcEndpoints } from '../src/main/rpc/env.ts';
import type { RpcContext } from '../src/main/rpc/types.ts';
import { Store } from '../src/main/store.ts';
import { EnvironmentRepository } from '../src/main/store/environments.ts';

async function withRepo(run: (ctx: { store: Store; repo: EnvironmentRepository; dir: string }) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-w1-atomic-'));
  try {
    const store = new Store(dir);
    await store.load();
    const repo = new EnvironmentRepository(dir, () => openDatabase(path.join(dir, 'warren.db')));
    await run({ store, repo, dir });
  } finally {
    closeDatabases();
    await rm(dir, { recursive: true, force: true });
  }
}

function makeRpcCtx(params: Record<string, unknown>, onCreate: (input: unknown) => unknown): RpcContext {
  return {
    method: 'env.create',
    params,
    space: 'agent',
    str: (key) => {
      const value = params[key];
      if (typeof value !== 'string' || !value) throw new Error(`missing ${key}`);
      return value;
    },
    optStr: (key) => (typeof params[key] === 'string' && params[key] ? (params[key] as string) : undefined),
    reqNum: (key) => Number(params[key]),
    tabRef: (key) => params[key] as string | number,
    deps: {
      manager: {
        create: (input: unknown) => onCreate(input),
      },
    } as unknown as RpcContext['deps'],
  } as RpcContext;
}

test('F08: 删分组在前 → 创建返回 GROUP_NOT_FOUND 且零脏行；改选后同 ID 一次成功', async () => {
  await withRepo(async ({ store, repo }) => {
    const group = store.createGroup({ id: 'grp-a', name: 'A 组' });
    store.removeGroup(group.id);

    assert.throws(
      () =>
        repo.create({
          id: 'groupcase',
          name: '分组用例',
          groupId: group.id,
          operationId: 'op-fail-1',
          createdBy: 'human',
        }),
      (err: Error & { code?: string }) => err.code === 'GROUP_NOT_FOUND',
    );

    // 数据库 environments 与 command_dedup 均为 0 新增
    const envCount = Number(
      (store.database.prepare('SELECT COUNT(*) AS n FROM environments').get() as { n: number }).n,
    );
    const dedupCount = Number(
      (store.database.prepare('SELECT COUNT(*) AS n FROM command_dedup').get() as { n: number }).n,
    );
    assert.equal(envCount, 0);
    assert.equal(dedupCount, 0);

    // 改选有效分组（或不分组）后用同一个 ID 一次创建成功
    const fallbackGroup = store.createGroup({ id: 'grp-b', name: 'B 组' });
    const created = repo.create({
      id: 'groupcase',
      name: '分组用例',
      groupId: fallbackGroup.id,
      operationId: 'op-retry-2',
      createdBy: 'human',
    });
    assert.equal(created.id, 'groupcase');
    assert.equal(created.groupId, 'grp-b');
    assert.equal(store.list().length, 1);
  });
});

test('F08: 创建在前 → 删分组在后，环境平滑归入未分组', async () => {
  await withRepo(async ({ store, repo }) => {
    const group = store.createGroup({ id: 'grp-live', name: '活跃组' });
    const created = repo.create({
      id: 'env-1',
      name: '环境1',
      groupId: group.id,
      operationId: 'op-live-1',
      createdBy: 'human',
    });
    assert.equal(created.groupId, group.id);

    const detached = store.removeGroup(group.id);
    assert.equal(detached.detached, 1);

    const after = store.get('env-1');
    assert.ok(after);
    assert.equal(after.groupId, undefined);
  });
});

test('F08: 同 operationId 重试幂等返回既有环境（不抛 ENV_EXISTS），即使原分组随后被删', async () => {
  await withRepo(async ({ store, repo }) => {
    const group = store.createGroup({ id: 'grp-idem', name: '幂等组' });
    const first = repo.create({
      id: 'idem-env',
      name: '幂等环境',
      groupId: group.id,
      operationId: 'op-same-123',
      createdBy: 'human',
    });
    assert.equal(first.id, 'idem-env');

    // 删除分组后用相同 operationId 重试仍幂等返回既有环境
    store.removeGroup(group.id);
    const second = repo.create({
      id: 'idem-env',
      name: '另一个名字',
      groupId: group.id,
      operationId: 'op-same-123',
      createdBy: 'agent',
    });
    assert.equal(second.id, first.id);
    assert.equal(second.name, first.name);
    assert.equal(store.list().length, 1);

    // 换新 operationId 同 ID 创建必须抛 ENV_EXISTS
    assert.throws(
      () =>
        repo.create({
          id: 'idem-env',
          name: '撞车',
          operationId: 'op-other-456',
          createdBy: 'human',
        }),
      (err: Error & { code?: string }) => err.code === 'ENV_EXISTS',
    );

    // 删除实体后复用同 operationId 可重新创建（无主键冲突）
    store.remove('idem-env');
    const recreated = repo.create({
      id: 'idem-env',
      name: '重建环境',
      operationId: 'op-same-123',
      createdBy: 'human',
    });
    assert.equal(recreated.name, '重建环境');
  });
});

test('F08: command_dedup 自动裁剪至最多 1000 条，且 Store.create 运行时透传 operationId 与 groupId', async () => {
  await withRepo(async ({ store, repo }) => {
    const seed = store.database.prepare(
      'INSERT INTO command_dedup (domain, operation_id, entity_id, created_at) VALUES (?, ?, ?, ?)',
    );
    for (let i = 0; i < 1005; i += 1) {
      seed.run(
        'env.create',
        `seed-${i}`,
        `missing-${i}`,
        `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      );
    }
    const created = store.create({
      id: 'prune-env',
      name: '裁剪测试',
      groupId: null,
      operationId: 'op-prune-last',
      createdBy: 'human',
    });
    assert.equal(created.id, 'prune-env');

    const count = Number((store.database.prepare('SELECT COUNT(*) AS n FROM command_dedup').get() as { n: number }).n);
    assert.equal(count, 1000);

    const retry = repo.create({
      id: 'prune-env',
      operationId: 'op-prune-last',
    });
    assert.equal(retry.id, 'prune-env');
  });
});

test('F08: EnvLifecycle.create 同 operationId 幂等重试只写 1 条 environment.created 事件且只广播 1 次', async () => {
  await withRepo(async ({ store }) => {
    const group = store.createGroup({ id: 'grp-lc', name: '生命周期组' });
    let changeCount = 0;
    const lifecycle = new EnvLifecycle({
      store,
      prepareSession: async () => {
        throw new Error('not used');
      },
      prepareWakeSession: () => {
        throw new Error('not used');
      },
      clearStorageData: async () => {},
      dropNet: () => {},
      wireDownloads: () => {},
      attachSessionTelemetry: () => {},
      detachNet: () => {},
      detachTelemetry: () => {},
      isNetBusy: () => false,
      createSpaceManager: () => {
        throw new Error('not used');
      },
      newTabUrl: () => 'about:blank',
      decorate: (env) => env,
      onChange: () => {
        changeCount += 1;
      },
      clearSelectedIf: () => {},
      selectEnv: () => {},
      getSelectedId: () => undefined,
      hasLiveLease: () => false,
      clearLeaseAndShield: () => {},
      closeEnvDevTools: () => {},
      destroyAllDevTools: () => {},
      emitBusEvent: () => {},
    });

    const first = lifecycle.create({
      id: 'lc-idem',
      name: '幂等生命周期',
      groupId: group.id,
      operationId: 'op-lc-1',
      createdBy: 'human',
    });
    store.removeGroup(group.id);
    const second = lifecycle.create({
      id: 'lc-idem',
      name: '重试别名',
      groupId: group.id,
      operationId: 'op-lc-1',
      createdBy: 'agent',
    });

    assert.equal(second.id, first.id);
    assert.equal(second.name, first.name);
    const createdEvents = store.events('lc-idem').filter((item) => item.type === 'environment.created');
    assert.equal(createdEvents.length, 1);
    assert.equal(changeCount, 1);
  });
});

test('F08: env.create RPC 声明并归一化 groupId 与 operationId，强制 createdBy=agent', async () => {
  await withRepo(async ({ repo }) => {
    const endpoint = envRpcEndpoints['env.create']!;
    assert.ok(endpoint.params.includes('groupId?'));
    assert.ok(endpoint.params.includes('operationId?'));

    const captured: unknown[] = [];
    const ctxNull = makeRpcCtx(
      { id: 'rpc-a', name: 'RPC A', groupId: null, operationId: '  op-rpc-1  ', createdBy: 'human' },
      (input) => {
        captured.push(input);
        return repo.create(input as Parameters<EnvironmentRepository['create']>[0]);
      },
    );
    const createdA = (await endpoint.handler(ctxNull)) as { groupId?: string; createdBy: string };
    assert.equal(createdA.groupId, undefined);
    assert.equal(createdA.createdBy, 'agent');
    assert.deepEqual((captured[0] as Record<string, unknown>).operationId, 'op-rpc-1');

    const ctxEmpty = makeRpcCtx({ id: 'rpc-b', name: 'RPC B', groupId: '   ', operationId: '' }, (input) => {
      captured.push(input);
      return repo.create(input as Parameters<EnvironmentRepository['create']>[0]);
    });
    await endpoint.handler(ctxEmpty);
    assert.equal((captured[1] as Record<string, unknown>).groupId, undefined);
    assert.equal((captured[1] as Record<string, unknown>).operationId, undefined);

    const ctxMissingGroup = makeRpcCtx({ id: 'rpc-c', groupId: 'no-such-group', operationId: 'op-rpc-3' }, (input) =>
      repo.create(input as Parameters<EnvironmentRepository['create']>[0]),
    );
    assert.throws(
      () => endpoint.handler(ctxMissingGroup),
      (err: Error & { code?: string }) => err.code === 'GROUP_NOT_FOUND',
    );
    assert.equal(repo.get('rpc-c'), undefined);
  });
});
