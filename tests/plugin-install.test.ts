import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCli } from '../bin/cli.mjs';
import { dispatchRpc } from '../src/main/rpc/registry.ts';
import { createTestPluginHost } from './helpers/plugin-host.ts';

async function createSamplePlugin(dir: string, id: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: `warren-plugin-${id.split('.').at(-1)}`,
      version: '0.1.0',
      files: ['server.js'],
      warren: {
        id,
        name: 'Uninstall Contract Demo',
        apiVersion: '4',
        runtime: 'sandbox',
        server: 'server.js',
        permissions: ['environment.read', 'environment.write', 'storage.write'],
        contributes: {
          commands: [{ name: 'writeData', summary: '写入 KV/SQL/日志' }],
          settings: [
            { key: 'mode', label: '模式', type: 'string', default: 'default' },
            { key: 'apiToken', label: '密钥', type: 'secret' },
          ],
        },
      },
    }),
  );
  await writeFile(
    path.join(dir, 'server.js'),
    `module.exports = {
      async writeData(ctx) {
        await ctx.host.storage.kv.set('draft', { keep: true });
        await ctx.host.storage.sql.migrate(['CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, v TEXT)']);
        await ctx.host.storage.sql.run('INSERT OR REPLACE INTO items (id, v) VALUES (?, ?)', ['k1', 'saved']);
        await ctx.host.log.info('wrote sample data');
        return { ok: true };
      },
    };`,
  );
}

test('PluginHost 能从 path 包安装、启用、运行、更新、卸载', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'warren-plugin-host-'));
  const { host, cleanup } = createTestPluginHost(root);

  try {
    await host.load();
    const installed = await host.install('path:plugins/account-manager');
    assert.equal(installed.id, 'com.warren.accounts');
    assert.equal(installed.packageName, 'warren-plugin-account-manager');
    assert.equal(installed.enabled, false);
    assert.match(installed.source, /^path:/);

    await host.enable(installed.id);
    const output = (await host.run(installed.id, 'list', { environmentId: '', input: {} })) as {
      result: { accounts: unknown[] };
    };
    assert.deepEqual(output.result.accounts, []);

    const updated = await host.update(installed.id);
    assert.equal(updated.enabled, true);
    assert.equal(updated.status, 'running');

    await host.uninstall(installed.id);
    assert.deepEqual(await host.list(), []);
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('D-01：默认卸载保留 plugin-data/KV/日志，但总是撤销权限与 secret；purgeData=true 彻底清空', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'warren-plugin-d01-'));
  const srcDir = path.join(root, 'src-plugin');
  const pluginId = 'com.test.d01';
  const { host, db, cleanup } = createTestPluginHost(root);

  try {
    await createSamplePlugin(srcDir, pluginId);
    await host.load();
    await host.install(`path:${srcDir}`);
    await host.grant(pluginId, ['environment.write']);
    await host.setSetting(pluginId, 'mode', 'custom');
    await host.setSetting(pluginId, 'apiToken', '[REDACTED]');
    await host.enable(pluginId);
    await host.run(pluginId, 'writeData', { environmentId: '' });

    const dataDir = path.join(root, 'plugin-data', pluginId);
    const pluginDir = path.join(root, 'plugins', pluginId);
    assert.equal(existsSync(path.join(dataDir, 'data.db')), true);

    // 1. 默认卸载（purgeData = false）：删除代码目录，保留 plugin-data、非 secret 的 plugin_values 与 plugin_logs，
    //    但总是撤销 granted 权限与 scope='secret' 密钥。
    await host.uninstall(pluginId);
    assert.equal(existsSync(pluginDir), false, '插件代码目录必须被删除');
    assert.equal(existsSync(path.join(dataDir, 'data.db')), true, '默认卸载必须保留 plugin-data/data.db');

    const secretRows = db
      .prepare("SELECT key FROM plugin_values WHERE plugin_id = ? AND scope = 'secret'")
      .all(pluginId);
    assert.equal(secretRows.length, 0, '默认卸载也必须清除 scope=secret 密钥');

    const kvRows = db.prepare("SELECT key FROM plugin_values WHERE plugin_id = ? AND scope = 'kv'").all(pluginId);
    assert.equal(kvRows.length, 1, '默认卸载保留 KV 数据');

    const logRows = db.prepare('SELECT message FROM plugin_logs WHERE plugin_id = ?').all(pluginId);
    assert.ok(logRows.length >= 1, '默认卸载保留插件日志');

    // 重装后：先前批准的 confirm 权限（environment.write）已撤销，且 secret 已清除
    const reinstalled = await host.install(`path:${srcDir}`);
    assert.equal(reinstalled.granted.includes('environment.write'), false, '重装不得沿用已撤销的 confirm 权限');
    assert.equal(reinstalled.settings.find((s) => s.key === 'apiToken')?.configured, false);
    assert.equal(reinstalled.settings.find((s) => s.key === 'mode')?.value, 'custom');

    // 2. purgeData = true：连同 plugin-data、plugin_values 与 plugin_logs 彻底清空
    await host.uninstall(pluginId, { purgeData: true });
    assert.equal(existsSync(pluginDir), false);
    assert.equal(existsSync(dataDir), false, 'purgeData=true 必须删除 plugin-data 目录');
    assert.equal(db.prepare('SELECT 1 FROM plugin_values WHERE plugin_id = ?').all(pluginId).length, 0);
    assert.equal(db.prepare('SELECT 1 FROM plugin_logs WHERE plugin_id = ?').all(pluginId).length, 0);
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('D-01：保留数据卸载前安全迁移旧版插件目录内未迁移的 data.db* 到 plugin-data，且不覆盖已有新库', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'warren-plugin-legacy-migrate-'));
  const srcDir = path.join(root, 'src-legacy');
  const pluginId = 'com.test.legacy';
  const { host, cleanup } = createTestPluginHost(root);

  try {
    await createSamplePlugin(srcDir, pluginId);
    await host.load();
    await host.install(`path:${srcDir}`);

    const pluginDir = path.join(root, 'plugins', pluginId);
    const dataDir = path.join(root, 'plugin-data', pluginId);
    // 模拟从未启动迁移过的旧版包目录内残留 data.db 与 -wal
    await writeFile(path.join(pluginDir, 'data.db'), 'legacy-db-payload', 'utf8');
    await writeFile(path.join(pluginDir, 'data.db-wal'), 'legacy-wal-payload', 'utf8');

    await host.uninstall(pluginId, { purgeData: false });
    assert.equal(existsSync(pluginDir), false);
    assert.equal(await readFile(path.join(dataDir, 'data.db'), 'utf8'), 'legacy-db-payload');
    assert.equal(await readFile(path.join(dataDir, 'data.db-wal'), 'utf8'), 'legacy-wal-payload');

    // 若 plugin-data/<id>/data.db 已存在，再次卸载旧包目录绝不拿旧文件覆盖新库
    await host.install(`path:${srcDir}`);
    await writeFile(path.join(dataDir, 'data.db'), 'newer-active-db', 'utf8');
    await writeFile(path.join(pluginDir, 'data.db'), 'stale-copy', 'utf8');
    await host.uninstall(pluginId, { purgeData: false });
    assert.equal(await readFile(path.join(dataDir, 'data.db'), 'utf8'), 'newer-active-db');
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('D-01：CLI --purge-data 与 RPC plugin.uninstall 完整透传 purgeData 选项', async () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const fakeRpc = {
    call: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return { ok: true };
    },
    withLease: async () => undefined,
  };

  const origLog = console.log;
  const origWrite = process.stdout.write.bind(process.stdout);
  console.log = () => {};
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    assert.equal(await runCli(['plugin', 'uninstall', 'com.test.a', '--json'], { rpc: fakeRpc }), 0);
    assert.equal(await runCli(['plugin', 'uninstall', '--purge-data', 'com.test.b', '--json'], { rpc: fakeRpc }), 0);
    assert.equal(await runCli(['plugin', 'uninstall', 'com.test.c', '--purge-data', '--json'], { rpc: fakeRpc }), 0);
  } finally {
    console.log = origLog;
    process.stdout.write = origWrite;
  }

  assert.deepEqual(calls, [
    { method: 'plugin.uninstall', params: { id: 'com.test.a' } },
    { method: 'plugin.uninstall', params: { id: 'com.test.b', purgeData: true } },
    { method: 'plugin.uninstall', params: { id: 'com.test.c', purgeData: true } },
  ]);

  // RPC 服务端强制透传 adminCaller='agent-rpc' 与 purgeData 给 plugins.uninstall
  const received: Array<{ id: string; purgeData: boolean | undefined; adminCaller: string | undefined }> = [];
  const deps = {
    manager: {} as never,
    store: {} as never,
    plugins: {
      uninstall: async (id: string, options?: { purgeData?: boolean; adminCaller?: string }) => {
        received.push({ id, purgeData: options?.purgeData, adminCaller: options?.adminCaller });
      },
    } as never,
    isPackaged: false,
    quit: () => {},
  };
  await dispatchRpc(deps, 'plugin.uninstall', { id: 'com.test.a' });
  await dispatchRpc(deps, 'plugin.uninstall', { id: 'com.test.b', purgeData: true });
  assert.deepEqual(received, [
    { id: 'com.test.a', purgeData: false, adminCaller: 'agent-rpc' },
    { id: 'com.test.b', purgeData: true, adminCaller: 'agent-rpc' },
  ]);
});
