import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EVENT_LIMIT, Store } from '../src/main/store.ts';
import { closeDatabases } from '../src/main/db.ts';

async function withStore(run: (store: Store, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-store-'));
  try {
    const store = new Store(dir);
    await store.load();
    await run(store, dir);
    closeDatabases();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('create assigns order per group and persists groups', async () => {
  await withStore(async (store, dir) => {
    const group = store.createGroup({ name: '生产' });
    store.create({ id: 'a', groupId: group.id });
    store.create({ id: 'b', groupId: group.id });
    store.create({ id: 'c' });

    assert.equal(store.configFor('a')!.order, 0);
    assert.equal(store.configFor('b')!.order, 1, '组内递增');
    assert.equal(store.configFor('c')!.order, 0, '未分组自成一档');

    // 持久化断言用「重开一次读同一个目录」，不看存储格式——
    // 这一轮刚从 JSON 换到 SQLite，测格式的断言会跟着格式一起烂掉
    const reopened = new Store(dir);
    await reopened.load();
    assert.equal(reopened.listGroups().length, 1);
    assert.equal(reopened.list().length, 3);
    closeDatabases();
  });
});

test('create rejects environment ids that can escape the storage root', async () => {
  await withStore(async (store) => {
    for (const id of ['', '.', '..', 'a/b', '/abs', 'a\\b', '../x']) {
      assert.throws(
        () => store.create({ id }),
        (error: Error & { code?: string }) => error.code === 'BAD_REQUEST',
        `id ${JSON.stringify(id)} 必须被拒绝`,
      );
    }
    for (const id of ['alpha', 'a1', 'my.env', 'my-env']) {
      store.create({ id });
      assert.ok(store.configFor(id), `id ${id} 应该被接受`);
    }
  });
});

test('storagePathFor keeps legacy bad ids inside the sessions root', async () => {
  await withStore(async (store, dir) => {
    const escaped = store.storagePathFor('../../../../tmp/warren-escape');
    assert.equal(escaped.startsWith(path.join(dir, 'sessions') + path.sep), true, '坏 id 不能逃出 sessions');
    assert.equal(store.storagePathFor('alpha'), path.join(dir, 'sessions', 'alpha'), '正常 id 路径不变');
  });
});

test('removing a group keeps its environments and detaches them', async () => {
  await withStore(async (store) => {
    const group = store.createGroup({ name: '临时' });
    store.create({ id: 'a', groupId: group.id });
    store.create({ id: 'b', groupId: group.id });

    const result = store.removeGroup(group.id);
    assert.equal(result.detached, 2);
    assert.equal(store.list().length, 2, '删组不能删环境');
    assert.deepEqual(store.listGroups(), []);
    assert.ok(store.list().every((e) => e.groupId === undefined));
  });
});

test('moving to an unknown group is refused', async () => {
  await withStore(async (store) => {
    store.create({ id: 'a' });
    assert.throws(
      () => store.moveToGroup('a', 'ghost'),
      (error: Error & { code?: string }) => error.code === 'GROUP_NOT_FOUND',
    );
  });
});

test('reorder only affects the target group', async () => {
  await withStore(async (store) => {
    const g1 = store.createGroup({ name: 'A' });
    const g2 = store.createGroup({ name: 'B' });
    store.create({ id: 'a1', groupId: g1.id });
    store.create({ id: 'a2', groupId: g1.id });
    store.create({ id: 'b1', groupId: g2.id });

    store.reorderEnvironments(g1.id, ['a2', 'a1']);
    assert.equal(store.configFor('a2')!.order, 0);
    assert.equal(store.configFor('a1')!.order, 1);
    assert.equal(store.configFor('b1')!.order, 0, '别的组不受影响');
  });
});

test('写到 SQLite：不再产生 environments.json', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-store-'));
  try {
    const store = new Store(dir);
    await store.load();
    store.create({ id: 'a' });
    assert.equal(existsSync(path.join(dir, 'environments.json')), false, 'JSON 不该再被写出来');
    assert.equal(existsSync(path.join(dir, 'warren.db')), true);
    const reopened = new Store(dir);
    await reopened.load();
    assert.deepEqual(
      reopened.list().map((e) => e.id),
      ['a'],
    );
    closeDatabases();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('新建库不再建废弃空表 vault，且原子 setEnvPinned 并发不互覆盖', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-store-'));
  try {
    const store = new Store(dir);
    await store.load();
    const hasVault = store.database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vault'")
      .get();
    assert.equal(hasVault, undefined);
    store.setEnvPinned('a', true);
    store.setEnvPinned('b', true);
    assert.deepEqual(store.appSettings().pinnedEnvIds, ['a', 'b']);
    store.setEnvPinned('a', false);
    assert.deepEqual(store.appSettings().pinnedEnvIds, ['b']);
    closeDatabases();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('事件落盘：重启之后还读得到（JSON 时代是内存缓冲，重启即清空）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-store-'));
  try {
    const store = new Store(dir);
    await store.load();
    store.record({
      id: 'e1',
      type: 'test.event',
      actor: 'system',
      message: '落盘了吗',
      createdAt: new Date().toISOString(),
    });
    closeDatabases();

    const reopened = new Store(dir);
    await reopened.load();
    assert.deepEqual(
      reopened.events().map((e) => e.message),
      ['落盘了吗'],
    );
    assert.equal(reopened.events('nope').length, 0, '按环境过滤');
    closeDatabases();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('事件表封顶：超过水位就把最老的删掉（清理按批做，最多到水位 + 99）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-store-'));
  try {
    const store = new Store(dir);
    await store.load();
    for (let index = 0; index < EVENT_LIMIT + 150; index += 1) {
      store.record({
        id: `e${index}`,
        type: 'test.event',
        actor: 'system',
        message: `第 ${index} 条`,
        createdAt: new Date(1700000000000 + index).toISOString(),
      });
    }
    const kept = store.events(undefined, EVENT_LIMIT + 1000);
    assert.ok(kept.length <= EVENT_LIMIT + 99, `最多到水位 + 99，实际 ${kept.length}`);
    assert.ok(kept.length >= EVENT_LIMIT, `不该提前删，实际 ${kept.length}`);
    assert.equal(kept[0].message, '第 100 条', '删的是最老的（5150 条时清掉前 100 条）');
    closeDatabases();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('库损坏也能起来：挪到一边再开一个新的，不把应用卡死', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-store-'));
  try {
    // 一个不是 SQLite 的 warren.db
    await writeFile(path.join(dir, 'warren.db'), '这不是数据库');
    const store = new Store(dir);
    await store.load();
    assert.deepEqual(store.list(), [], '坏库当成空 store');
    const leftovers = (await import('node:fs'))
      .readdirSync(dir)
      .filter((name) => name.startsWith('warren.db.corrupt-'));
    assert.equal(leftovers.length, 1, '坏库要留档，不能直接删');
    await store.create({ id: 'a' });
    assert.deepEqual(
      store.list().map((e) => e.id),
      ['a'],
      '新库照常用',
    );
    closeDatabases();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('按域偏好：保存缩放与视口预设并在删环境时连带清理', async () => {
  await withStore(async (store) => {
    store.create({ id: 'a' });
    store.create({ id: 'b' });

    const saved = store.setDomainPref('a', 'https://example.com', {
      zoomFactor: 1.25,
      viewportPreset: 'mobile-390',
    });
    assert.equal(saved.zoomFactor, 1.25);
    assert.equal(saved.viewportPreset, 'mobile-390');
    assert.equal(store.domainPref('a', 'https://example.com')?.zoomFactor, 1.25);

    store.setDomainPref('a', 'https://example.com', { viewportPreset: null });
    const updated = store.domainPref('a', 'https://example.com');
    assert.equal(updated?.zoomFactor, 1.25);
    assert.equal(updated?.viewportPreset, undefined);

    store.setDomainPref('b', 'https://example.com', { zoomFactor: 0.9 });
    assert.equal(store.listDomainPrefs('a').length, 1);

    assert.equal(store.removeDomainPref('b', 'https://example.com'), true);
    assert.equal(store.removeDomainPref('b', 'https://example.com'), false);
    assert.equal(store.domainPref('b', 'https://example.com'), undefined);

    store.recordUrlHistory('https://example.com/a');
    store.recordUrlHistory('https://example.com/b');
    assert.equal(store.searchUrlHistory('example.com').length, 2);
    assert.equal(store.clearUrlHistory(), 2);
    assert.equal(store.searchUrlHistory('example.com').length, 0);

    store.remove('a');
    assert.equal(store.domainPref('a', 'https://example.com'), undefined);
  });
});
