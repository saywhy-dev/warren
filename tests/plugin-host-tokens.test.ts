import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EnvironmentManager } from '../src/main/environments.ts';
import { closeDatabases, openDatabase } from '../src/main/db.ts';
import { PluginHost } from '../src/main/plugins/host.ts';
import { isManagedWhistleCa } from '../src/main/plugins/plugin-proxy-cleanup.ts';
import { createStubStore, createTestPluginHost } from './helpers/plugin-host.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const PACK_SCRIPT = path.join(ROOT, 'scripts', 'pack-official-plugins.mjs');
const CATALOG_DIR = path.join(ROOT, 'build', 'official-plugins');

async function writeAppPlugin(dir: string, id: string, version = '1.0.0'): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: `warren-plugin-${id.split('.').at(-1)}`,
      version,
      files: ['server.js', 'app.js'],
      warren: {
        id,
        name: `App ${id}`,
        apiVersion: '4',
        runtime: 'sandbox',
        server: 'server.js',
        app: 'app.js',
        permissions: ['ui.mount', 'environment.read', 'storage.write', 'rpc.serve'],
        contributes: { commands: [{ name: 'ping', summary: 'ping' }], rpc: ['ping'] },
      },
    }),
  );
  await writeFile(path.join(dir, 'server.js'), `module.exports = { async ping() { return { v: '${version}' }; } };`);
  await writeFile(path.join(dir, 'app.js'), 'export function register() {}');
}

void test('capabilityToken：按 (webContentsId, pluginId, rev) 隔离、升级/禁用即吊销且 rev 失配无效', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'warren-cap-token-'));
  const pluginDir = path.join(root, 'src-app');
  const { host, cleanup } = createTestPluginHost(root);
  try {
    await writeAppPlugin(pluginDir, 'com.test.cap', '1.0.0');
    await host.load();
    await host.install(`path:${pluginDir}`);
    await host.enable('com.test.cap');

    const [wc1] = host.issueCapabilityTokens(101, await host.list());
    const [wc2] = host.issueCapabilityTokens(202, await host.list());
    assert.ok(wc1?.capabilityToken);
    assert.ok(wc2?.capabilityToken);
    assert.notEqual(wc1.capabilityToken, wc2.capabilityToken);

    // 跨 webContentsId 解析必须返回 null
    assert.equal(host.resolveCapabilityToken(101, wc2.capabilityToken!), null);
    assert.equal(host.resolveCapabilityToken(202, wc1.capabilityToken!), null);
    assert.equal(host.resolveCapabilityToken(101, wc1.capabilityToken!)?.pluginId, 'com.test.cap');

    // 重复签发同 rev 复用原 token
    const [wc1Again] = host.issueCapabilityTokens(101, await host.list());
    assert.equal(wc1Again?.capabilityToken, wc1.capabilityToken);

    // 升级后 rev 变更，旧 token 立即失效
    await writeAppPlugin(pluginDir, 'com.test.cap', '1.1.0');
    await host.update('com.test.cap');
    assert.equal(host.resolveCapabilityToken(101, wc1.capabilityToken!), null);
    const [wc1Updated] = host.issueCapabilityTokens(101, await host.list());
    assert.ok(wc1Updated?.capabilityToken);
    assert.notEqual(wc1Updated.capabilityToken, wc1.capabilityToken);

    // 禁用后 token 立即吊销
    await host.disable('com.test.cap');
    assert.equal(host.resolveCapabilityToken(101, wc1Updated.capabilityToken!), null);
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

void test('hasUnofficialAppMounted：非官方污点单向持久化（disable/uninstall 不洗白），仅销毁 webContents 可清', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'warren-taint-'));
  const pluginDir = path.join(root, 'src-unofficial');
  const { host, cleanup } = createTestPluginHost(root);
  try {
    await writeAppPlugin(pluginDir, 'com.test.unofficial');
    await host.load();
    await host.install(`path:${pluginDir}`);
    await host.enable('com.test.unofficial');

    assert.equal(host.hasUnofficialAppMounted(77), false);
    host.issueCapabilityTokens(77, await host.list());
    assert.equal(host.hasUnofficialAppMounted(77), true);
    assert.equal(host.hasUnofficialAppMounted(88), false);
    assert.equal(host.hasUnofficialAppMounted(), true);

    // 禁用与卸载均不得洗白当前 Realm 的污点
    await host.disable('com.test.unofficial');
    assert.equal(host.hasUnofficialAppMounted(77), true);
    await host.uninstall('com.test.unofficial');
    assert.equal(host.hasUnofficialAppMounted(77), true);

    // 仅主框架导航/销毁 webContents 清除污点
    host.revokeCapabilityTokensForWebContents(77);
    assert.equal(host.hasUnofficialAppMounted(77), false);
    assert.equal(host.hasUnofficialAppMounted(), false);
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

void test('官方离线包 SHA-256 校验通过后不污染 Realm；篡改目录清单/归档拒绝或判非官方', async () => {
  execFileSync(process.execPath, [PACK_SCRIPT], { cwd: ROOT, stdio: 'pipe' });
  const root = await mkdtemp(path.join(tmpdir(), 'warren-official-sha-'));
  const db = openDatabase(path.join(root, 'warren.db'));
  const host = new PluginHost({
    root: path.join(root, 'plugins'),
    manager: {} as EnvironmentManager,
    store: createStubStore().store,
    db,
    appVersion: '0.3.5',
    officialCatalogDir: CATALOG_DIR,
    reconnectBaseMs: 0,
  });

  try {
    await host.load();
    await host.installOfficial('com.warren.accounts');
    await host.enable('com.warren.accounts');
    const [issued] = host.issueCapabilityTokens(55, await host.list());
    assert.ok(issued?.capabilityToken);
    assert.equal(host.hasUnofficialAppMounted(55), false, '随包校验通过的官方插件不得触发非官方污点');

    // 篡改 1 字节的官方归档在 installOfficial 时必须报 PLUGIN_ARCHIVE_HASH_MISMATCH
    const tamperedDir = path.join(root, 'tampered');
    await mkdir(tamperedDir, { recursive: true });
    const catalog = JSON.parse(await readFile(path.join(CATALOG_DIR, 'official-catalog.json'), 'utf8')) as {
      plugins: Array<{ id: string; archiveFileName: string }>;
    };
    const acct = catalog.plugins.find((item) => item.id === 'com.warren.accounts')!;
    const raw = Buffer.from(await readFile(path.join(CATALOG_DIR, acct.archiveFileName)));
    raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 0x01;
    await writeFile(path.join(tamperedDir, acct.archiveFileName), raw);
    await copyFile(path.join(CATALOG_DIR, 'official-catalog.json'), path.join(tamperedDir, 'official-catalog.json'));

    const badHost = new PluginHost({
      root: path.join(root, 'plugins-bad'),
      manager: {} as EnvironmentManager,
      store: createStubStore().store,
      db,
      appVersion: '0.3.5',
      officialCatalogDir: tamperedDir,
      reconnectBaseMs: 0,
    });
    try {
      await assert.rejects(
        () => badHost.installOfficial('com.warren.accounts'),
        (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_HASH_MISMATCH',
      );
    } finally {
      await badHost.dispose();
    }
  } finally {
    await host.dispose();
    closeDatabases();
    await rm(root, { recursive: true, force: true });
  }
});

void test('停用运行中插件自动触发 Whistle 代理还原（revertPluginManagedConfigs）', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'warren-disable-proxy-'));
  const pluginDir = path.join(root, 'src-proxy');
  const reverted: string[] = [];
  const fakeManager = {
    revertPluginManagedConfigs: async (pluginId: string) => {
      reverted.push(pluginId);
      return ['env-1'];
    },
  } as unknown as EnvironmentManager;

  const { host, cleanup } = createTestPluginHost(root, { manager: fakeManager });
  try {
    await writeAppPlugin(pluginDir, 'com.warren.whistle');
    await host.load();
    await host.install(`path:${pluginDir}`);
    await host.enable('com.warren.whistle');
    assert.equal(isManagedWhistleCa('/tmp/env/trusted-ca.pem'), true);
    assert.equal(isManagedWhistleCa('/tmp/env/custom.pem', 'com.warren.whistle'), true);
    assert.equal(isManagedWhistleCa('/tmp/env/corp.pem', 'com.other.plugin'), false);
    assert.equal(isManagedWhistleCa(undefined), false);
    reverted.length = 0;
    await host.disable('com.warren.whistle');
    assert.deepEqual(reverted, ['com.warren.whistle']);
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});
