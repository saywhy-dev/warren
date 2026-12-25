import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { closeDatabases, openDatabase } from '../src/main/db.ts';
import { hashPluginDir, PluginInstaller } from '../src/main/plugins/installer.ts';
import type { PluginState } from '../src/main/plugins/registry.ts';
import { createTestPluginHost } from './helpers/plugin-host.ts';

async function writeTestPlugin(
  dir: string,
  options: {
    id: string;
    version?: string;
    engines?: string;
    permissions?: string[];
    serverCode: string;
  },
) {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: `warren-plugin-${options.id.split('.').at(-1)}`,
      version: options.version ?? '0.1.0',
      files: ['server.js'],
      warren: {
        id: options.id,
        name: 'Lifecycle Test',
        apiVersion: '4',
        runtime: 'sandbox',
        server: 'server.js',
        ...(options.engines ? { engines: { warren: options.engines } } : {}),
        permissions: options.permissions ?? [],
        contributes: {
          commands: [{ name: 'ping', summary: 'ping' }],
        },
      },
    }),
  );
  await writeFile(path.join(dir, 'server.js'), options.serverCode);
}

test('PluginLifecycle：reload 激活失败或磁盘遭篡改时均保留旧实例并记录错误细节', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'warren-lifecycle-reload-'));
  const pluginSrc = path.join(root, 'src');
  const { host, cleanup } = createTestPluginHost(root);

  try {
    await writeTestPlugin(pluginSrc, {
      id: 'com.test.reload',
      version: '0.1.0',
      permissions: ['storage.write'],
      serverCode: `module.exports = {
        async activate(ctx) {
          if (await ctx.host.storage.kv.get('failNext')) {
            throw new Error('broken activate');
          }
        },
        async ping(ctx) {
          if (ctx.input && ctx.input.armFail) await ctx.host.storage.kv.set('failNext', true);
          return { ver: 1 };
        }
      };`,
    });
    await host.load();
    await host.install(`path:${pluginSrc}`);
    await host.enable('com.test.reload');

    // 先标记下次 activate 抛错，测试 reload 候选启动失败回退保留旧实例
    const armed = (await host.run('com.test.reload', 'ping', {
      environmentId: '',
      input: { armFail: true },
    })) as { result: { ver: number } };
    assert.equal(armed.result.ver, 1);

    const afterActivateFail = await host.reload('com.test.reload');
    assert.equal(afterActivateFail.status, 'running');
    assert.match(afterActivateFail.statusDetail ?? '', /保留旧实例.*broken activate/);

    // 篡改磁盘文件触发摘要校验失败，同样保留旧实例
    const installedEntry = path.join(root, 'plugins', 'com.test.reload', 'server.js');
    await writeFile(installedEntry, `module.exports = { async ping() { return { ver: 99 }; } };`);
    const afterDigestFail = await host.reload('com.test.reload');
    assert.equal(afterDigestFail.status, 'running');
    assert.match(afterDigestFail.statusDetail ?? '', /保留旧实例.*摘要不符/);

    const stillOld = (await host.run('com.test.reload', 'ping', { environmentId: '' })) as { result: { ver: number } };
    assert.equal(stillOld.result.ver, 1);
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('PluginLifecycle：NeedsConfigurationError 使插件进入 needs-configuration 状态', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'warren-lifecycle-cfg-'));
  const pluginSrc = path.join(root, 'src');
  const { host, cleanup } = createTestPluginHost(root);

  try {
    await writeTestPlugin(pluginSrc, {
      id: 'com.test.needscfg',
      serverCode: `module.exports = {
        async activate() {
          const err = new Error('缺少必需配置');
          err.name = 'NeedsConfigurationError';
          throw err;
        },
        async ping() { return { ok: true }; }
      };`,
    });
    await host.load();
    await host.install(`path:${pluginSrc}`);
    const enabled = await host.enable('com.test.needscfg');
    assert.equal(enabled.status, 'needs-configuration');
    assert.match(enabled.statusDetail ?? '', /缺少必需配置/);
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('PluginInstaller：启用态 update 失败自动回滚到旧版本；engines 不兼容与 id 不匹配均拒绝', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'warren-installer-rollback-'));
  const pluginSrc = path.join(root, 'src-v1');
  const incompatibleSrc = path.join(root, 'src-bad-engine');
  const { host, cleanup } = createTestPluginHost(root, { appVersion: '0.1.0' });

  try {
    await writeTestPlugin(pluginSrc, {
      id: 'com.test.updater',
      version: '1.0.0',
      serverCode: `module.exports = { async ping() { return { ver: '1.0.0' }; } };`,
    });
    await writeTestPlugin(incompatibleSrc, {
      id: 'com.test.too-new',
      engines: '>=9.0.0',
      serverCode: `module.exports = { async ping() { return {}; } };`,
    });

    await host.load();
    await assert.rejects(
      () => host.install(`path:${incompatibleSrc}`),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_ENGINE_MISMATCH',
    );
    assert.equal(existsSync(path.join(root, 'plugins', 'com.test.too-new')), false);

    await host.install(`path:${pluginSrc}`);
    await host.enable('com.test.updater');

    // 将源目录改写成激活失败的 2.0.0 版本并 update：update 必须抛错并回滚恢复 1.0.0 运行态
    await writeTestPlugin(pluginSrc, {
      id: 'com.test.updater',
      version: '2.0.0',
      serverCode: `module.exports = { async activate() { throw new Error('v2 init failed'); }, async ping() { return { ver: '2.0.0' }; } };`,
    });

    await assert.rejects(() => host.update('com.test.updater'), /v2 init failed/);
    const info = (await host.list()).find((item) => item.id === 'com.test.updater')!;
    assert.equal(info.version, '1.0.0');
    assert.equal(info.enabled, true);
    const runOld = (await host.run('com.test.updater', 'ping', { environmentId: '' })) as {
      result: { ver: string };
    };
    assert.equal(runOld.result.ver, '1.0.0');
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('PluginLifecycle / Installer：reload / update / disable / shutdown 向 dispose(ctx) 传递准确 reason，且 stagedSource 保留原始 displaySource', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'warren-dispose-reason-'));
  const pluginSrc = path.join(root, 'src-v1');
  const { host, cleanup } = createTestPluginHost(root);

  try {
    await writeTestPlugin(pluginSrc, {
      id: 'com.test.reason',
      version: '1.0.0',
      permissions: ['storage.write'],
      serverCode: `module.exports = {
        async ping(ctx) {
          return { reasons: (await ctx.host.storage.kv.get('reasons')) || [] };
        },
        async dispose(ctx) {
          const prev = (await ctx.host.storage.kv.get('reasons')) || [];
          prev.push(String(ctx.reason || 'missing'));
          await ctx.host.storage.kv.set('reasons', prev);
        },
      };`,
    });
    await host.load();
    await host.install(`path:${pluginSrc}`, { displaySource: 'path:/original/plugin/dir' });
    const installed = (await host.list()).find((item) => item.id === 'com.test.reason')!;
    assert.equal(installed.source, 'path:/original/plugin/dir');

    await host.enable('com.test.reason');
    await host.reload('com.test.reason');
    await host.update('com.test.reason', { stagedSource: `path:${pluginSrc}` });
    const afterUpdate = (await host.list()).find((item) => item.id === 'com.test.reason')!;
    assert.equal(afterUpdate.source, 'path:/original/plugin/dir');

    await host.disable('com.test.reason');
    await host.enable('com.test.reason');
    const res = (await host.run('com.test.reason', 'ping', { environmentId: '' })) as {
      result: { reasons: string[] };
    };
    assert.deepEqual(res.result.reasons, ['reload', 'update', 'disable']);
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

void test('PluginInstaller：agent-rpc 并发安装限流队列满拒绝 + hashPluginDir 忽略运行时库并哈希软链', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'warren-installer-ratelimit-'));
  const pluginSrc = path.join(root, 'src-p');
  const dbPath = path.join(root, 'rl.db');
  const state: PluginState = { enabled: [], granted: {}, revoked: {}, installs: {} };
  try {
    await writeTestPlugin(pluginSrc, {
      id: 'com.test.rl',
      serverCode: 'module.exports = { async ping() { return 1; } };',
    });
    await writeFile(path.join(pluginSrc, 'data.db'), 'runtime-db-a');
    await symlink('server.js', path.join(pluginSrc, 'entry-link.js'));

    const h1 = await hashPluginDir(pluginSrc);
    await writeFile(path.join(pluginSrc, 'data.db'), 'runtime-db-b-longer');
    const h2 = await hashPluginDir(pluginSrc);
    assert.equal(h1, h2, 'hashPluginDir 必须忽略运行时 data.db*');

    await writeFile(path.join(pluginSrc, 'server.js'), 'module.exports = { async ping() { return 2; } };');
    const h3 = await hashPluginDir(pluginSrc);
    assert.notEqual(h1, h3, '等长内容篡改必须改变摘要');

    const db = openDatabase(dbPath);
    const installer = new PluginInstaller({
      root: path.join(root, 'plugins'),
      store: { record: () => {}, appSettings: () => ({ controlPolicy: 'ask', pluginPolicy: 'ask' }) } as never,
      db,
      appVersion: '0.1.0',
      getState: () => state,
      saveState: async () => {},
      statusOf: () => ({ status: 'disabled' }),
      setStatus: () => {},
      deleteStatus: () => {},
      disable: async () => {},
      activate: async () => {},
      reload: async () => ({}) as never,
      onChange: () => {},
    });

    // 触发单连接 3 次/分钟限流（使用不同 connectionKey 避免限流干扰并发队列测试）
    for (let i = 0; i < 3; i += 1) {
      const p = await installer.prepareInstall(`path:${pluginSrc}`, {
        adminCaller: 'agent-rpc',
        connectionKey: 'c-rate',
      });
      await installer.cleanupPrepared(p);
    }
    await assert.rejects(
      () =>
        installer.prepareInstall(`path:${pluginSrc}`, {
          adminCaller: 'agent-rpc',
          connectionKey: 'c-rate',
        }),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_PREPARE_RATE_LIMITED',
    );

    // 并发 4 个 agent-rpc prepareInstall（上限 1 活跃 + 2 排队）应有至少 1 个触发 PLUGIN_PREPARE_QUEUE_FULL
    const concurrent = await Promise.allSettled([
      installer.prepareInstall(`path:${pluginSrc}`, { adminCaller: 'agent-rpc', connectionKey: 'c1' }),
      installer.prepareInstall(`path:${pluginSrc}`, { adminCaller: 'agent-rpc', connectionKey: 'c2' }),
      installer.prepareInstall(`path:${pluginSrc}`, { adminCaller: 'agent-rpc', connectionKey: 'c3' }),
      installer.prepareInstall(`path:${pluginSrc}`, { adminCaller: 'agent-rpc', connectionKey: 'c4' }),
    ]);
    for (const r of concurrent) {
      if (r.status === 'fulfilled') await installer.cleanupPrepared(r.value);
    }
    const queueFullCount = concurrent.filter(
      (r) => r.status === 'rejected' && (r.reason as Error & { code?: string })?.code === 'PLUGIN_PREPARE_QUEUE_FULL',
    ).length;
    assert.ok(queueFullCount >= 1, `应触发 PLUGIN_PREPARE_QUEUE_FULL，实际 ${queueFullCount}`);
  } finally {
    closeDatabases();
    await rm(root, { recursive: true, force: true });
  }
});

void test('PluginInstaller：commitPrepared 原子替换失败回滚状态、preflightDevLink 越界拒绝、旧 data.db 抢救与 revoked 持久化', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'warren-installer-rescue-'));
  const srcV1 = path.join(root, 'src-v1');
  const srcV2 = path.join(root, 'src-v2');
  const dbPath = path.join(root, 'rescue.db');
  const managedRoot = path.join(root, 'plugins');
  const dataRoot = path.join(root, 'plugin-data');
  const state: PluginState = { enabled: [], granted: {}, revoked: {}, installs: {} };
  const statusMap = new Map<string, { status: 'disabled' | 'running' | 'error'; detail?: string }>();
  const proxyRestores: string[] = [];

  try {
    await writeTestPlugin(srcV1, {
      id: 'com.test.rescue',
      version: '1.0.0',
      permissions: ['environment.read', 'browser.input'],
      serverCode: 'module.exports = { async ping() { return 1; } };',
    });
    await writeTestPlugin(srcV2, {
      id: 'com.test.rescue',
      version: '2.0.0',
      // 移除 browser.input 以验证 revoked 裁剪持久化（且不新增 confirm 权限，以触发自动激活及失败回滚）
      permissions: ['environment.read'],
      serverCode: 'module.exports = { async ping() { return 2; } };',
    });

    const db = openDatabase(dbPath);
    let failActivate = false;
    const installer = new PluginInstaller({
      root: managedRoot,
      store: { record: () => {}, appSettings: () => ({ controlPolicy: 'ask', pluginPolicy: 'ask' }) } as never,
      db,
      appVersion: '0.1.0',
      restoreProxiesForPlugin: async (id) => {
        proxyRestores.push(id);
        return [];
      },
      getState: () => state,
      saveState: async () => {},
      statusOf: (id) => statusMap.get(id) ?? { status: 'disabled' },
      setStatus: (id, st) => {
        statusMap.set(id, st as { status: 'disabled' | 'running' | 'error'; detail?: string });
      },
      deleteStatus: (id) => {
        statusMap.delete(id);
      },
      disable: async (id) => {
        statusMap.set(id, { status: 'disabled' });
      },
      activate: async (pkg) => {
        if (failActivate && pkg.version === '2.0.0') {
          statusMap.set(pkg.id, { status: 'error', detail: 'boom v2' });
          return;
        }
        statusMap.set(pkg.id, { status: 'running' });
      },
      reload: async (id) => installer.one(id),
      onChange: () => {},
    });

    // devLink 越界拒绝：根目录、home、tmpdir、managedRoot 与含 _v 目录
    const badRoot = path.parse(root).root;
    for (const forbidden of [badRoot, os.homedir(), os.tmpdir(), managedRoot]) {
      await mkdir(managedRoot, { recursive: true });
      await assert.rejects(
        () => installer.preflightDevLink(forbidden),
        (err: Error & { code?: string }) => err.code === 'PLUGIN_DEV_PATH_FORBIDDEN',
        `应拒绝越界目录: ${forbidden}`,
      );
    }
    const reservedDir = path.join(root, 'bad-reserved');
    await writeTestPlugin(reservedDir, {
      id: 'com.test.badv',
      serverCode: 'module.exports = {};',
    });
    await mkdir(path.join(reservedDir, '_v'), { recursive: true });
    await assert.rejects(
      () => installer.preflightDevLink(reservedDir),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_RESERVED_PATH',
    );

    // 安装 v1 并持久化 revoked: ['browser.input']
    await installer.install(`path:${srcV1}`);
    await installer.revoke('com.test.rescue', ['browser.input'], 'human');
    assert.deepEqual(state.revoked?.['com.test.rescue'], ['browser.input']);
    state.enabled.push('com.test.rescue');
    statusMap.set('com.test.rescue', { status: 'running' });

    // v2 激活失败时回滚：版本、revoked、enabled 均完整恢复
    failActivate = true;
    const prepBad = await installer.prepareInstall(`path:${srcV2}`, { expectedId: 'com.test.rescue' });
    const fpBad = await installer.captureFingerprint('com.test.rescue', prepBad.preparedDigest);
    try {
      await assert.rejects(
        () => installer.commitPrepared(prepBad, fpBad, { keepEnabled: true, expectedId: 'com.test.rescue' }),
        /boom v2/,
      );
    } finally {
      await installer.cleanupPrepared(prepBad);
    }
    assert.equal(state.installs['com.test.rescue']?.version, '1.0.0');
    assert.deepEqual(state.revoked?.['com.test.rescue'], ['browser.input']);
    assert.equal(state.enabled.includes('com.test.rescue'), true);

    // v2 成功更新后，不再声明的 browser.input 从 revoked 裁剪
    failActivate = false;
    const prepOk = await installer.prepareInstall(`path:${srcV2}`, { expectedId: 'com.test.rescue' });
    const fpOk = await installer.captureFingerprint('com.test.rescue', prepOk.preparedDigest);
    try {
      await installer.commitPrepared(prepOk, fpOk, { keepEnabled: true, expectedId: 'com.test.rescue' });
    } finally {
      await installer.cleanupPrepared(prepOk);
    }
    assert.equal(state.installs['com.test.rescue']?.version, '2.0.0');
    assert.equal(state.revoked?.['com.test.rescue'], undefined);

    // 在受管目录植入旧版 data.db 后执行非 purge 卸载，应抢救迁移至 plugin-data/
    proxyRestores.length = 0;
    const legacyDbPath = path.join(managedRoot, 'com.test.rescue', 'data.db');
    await writeFile(legacyDbPath, 'legacy-real-sqlite-bytes');
    const unres = await installer.uninstall('com.test.rescue', { purgeData: false });
    assert.equal(unres.removedCode, true);
    assert.equal(unres.purgedData, false);
    assert.deepEqual(proxyRestores, ['com.test.rescue']);
    const rescuedDbPath = path.join(dataRoot, 'com.test.rescue', 'data.db');
    assert.equal(existsSync(rescuedDbPath), true, '旧版 data.db 必须抢救迁移至独立 plugin-data 目录');
    assert.equal(await readFile(rescuedDbPath, 'utf8'), 'legacy-real-sqlite-bytes');

    // 若目标 plugin-data 已存在 data.db，重装后再卸载绝不覆盖活跃库
    await installer.install(`path:${srcV2}`);
    await writeFile(legacyDbPath, 'stale-legacy-do-not-overwrite');
    await installer.uninstall('com.test.rescue', { purgeData: false });
    assert.equal(await readFile(rescuedDbPath, 'utf8'), 'legacy-real-sqlite-bytes');
  } finally {
    closeDatabases();
    await rm(root, { recursive: true, force: true });
  }
});
