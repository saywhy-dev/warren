import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/main/db.ts';
import { browserCapabilities } from '../src/main/plugins/api/browser.ts';
import { eventsCapabilities } from '../src/main/plugins/api/events.ts';
import { netCapabilities } from '../src/main/plugins/api/net.ts';
import { processCapabilities } from '../src/main/plugins/api/process.ts';
import { storageCapabilities } from '../src/main/plugins/api/storage.ts';
import type { CapabilityContext, HostApiDeps } from '../src/main/plugins/api/types.ts';
import { loadOfficialCatalog, previewOfficialPlugin } from '../src/main/plugins/official-catalog.ts';
import { PluginStorage } from '../src/main/plugins/storage.ts';
import { tierOf } from '../src/shared/permissions.ts';
import { gzipSync } from 'node:zlib';

function makeCapCtx(
  overrides: Partial<HostApiDeps> & {
    envId?: string;
    caller?: 'ui' | 'agent';
  } = {},
): CapabilityContext {
  const { envId = 'env-1', caller = 'agent', ...rest } = overrides;
  const deps: HostApiDeps = {
    pluginId: 'com.test.plugin',
    runtime: 'sandbox',
    currentEnvironmentId: () => envId,
    currentCaller: () => caller,
    require: () => undefined,
    manager: {
      get: (id: string) => ({
        id,
        name: id,
        status: 'running',
        activeSpace: 'agent',
        spaces: [{ id: 'agent', activeTabId: 'tab-1', tabs: [{ id: 'tab-1', documentVersion: 1 }] }],
      }),
      networkEntries: () => [],
      consoleEntries: () => [],
      cookieNames: async () => [],
      cookieCopy: async () => ({ copied: 1, names: ['sid'] }),
      cookieImport: async () => ({ written: 1, names: ['sid'] }),
      cookieClear: async () => ({ removed: 1 }),
    } as never,
    storage: {} as never,
    settings: { get: () => ({}) } as never,
    descriptors: [],
    record: () => undefined,
    log: () => undefined,
    signal: () => undefined,
    withLease: async (_env, fn) => fn('lease-1'),
    ...rest,
  };
  return {
    deps,
    env: () => envId,
    caller: () => caller,
    text: (v: unknown) =>
      typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '',
  };
}

void test('permissions 单一真源：Cookie 宽权限永在 denied，storage.cookie.port 位于 confirm', () => {
  assert.equal(tierOf('storage.cookie.read'), 'denied');
  assert.equal(tierOf('storage.cookie.write'), 'denied');
  assert.equal(tierOf('storage.cookie.port'), 'confirm');
});

void test('plugins/api/browser: 双空间 PageKey 路由拒绝 agent 越权操作 Person Space 与过期 expectedKey', async () => {
  const ctx = makeCapCtx({ caller: 'agent' });
  await assert.rejects(
    async () =>
      browserCapabilities['browser.snapshot']!.handler(ctx, {
        environmentId: 'env-1',
        space: 'person',
      }),
    (err: { code?: string }) => err.code === 'SPACE_FORBIDDEN',
  );

  await assert.rejects(
    async () =>
      browserCapabilities['browser.snapshot']!.handler(ctx, {
        environmentId: 'env-1',
        space: 'agent',
        expectedKey: { envId: 'env-1', spaceId: 'agent', tabId: 'tab-1', documentVersion: 99 },
      }),
    (err: { code?: string }) => err.code === 'TARGET_CHANGED',
  );
});

void test('plugins/api/net: 回环代理禁穿 + 凭据脱敏报错 + 归属插件放行走 proxyFetch', async () => {
  const target = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  const addr = target.address();
  if (!addr || typeof addr === 'string') throw new Error('missing port');
  const targetUrl = `http://127.0.0.1:${addr.port}/api`;
  const proxyWithSecret = 'http://alice:[REDACTED]@127.0.0.1:8899';

  try {
    const blockedCtx = makeCapCtx({
      pluginId: 'com.other.plugin',
      netGuard: { allowLoopbackPortsForTests: [addr.port] },
      manager: {
        get: (id: string) => ({
          id,
          status: 'running',
          proxy: proxyWithSecret,
          proxyOwnerPlugin: 'com.owner.whistle',
        }),
        proxyOwnerOf: () => 'com.owner.whistle',
      } as never,
    });
    await assert.rejects(
      async () => netCapabilities['net.fetch']!.handler(blockedCtx, targetUrl, { environmentId: 'env-1' }),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, 'PLUGIN_FETCH_PROXY_FORBIDDEN');
        assert.ok(!err.message.includes('alice:'), '报错绝不能泄露代理明文用户名');
        return true;
      },
    );

    let proxyFetchCalled = false;
    const ownerCtx = makeCapCtx({
      pluginId: 'com.owner.whistle',
      netGuard: { allowLoopbackPortsForTests: [addr.port] },
      proxyFetch: async () => {
        proxyFetchCalled = true;
        return {
          response: {
            status: 200,
            statusText: 'OK',
            url: targetUrl,
            headers: { 'content-type': 'application/json' },
            body: new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(new TextEncoder().encode('{"via":"proxy"}'));
                c.close();
              },
            }),
          },
        };
      },
      manager: {
        get: (id: string) => ({
          id,
          status: 'running',
          proxy: proxyWithSecret,
          proxyOwnerPlugin: 'com.owner.whistle',
        }),
        proxyOwnerOf: () => 'com.owner.whistle',
      } as never,
    });
    const res = (await netCapabilities['net.fetch']!.handler(ownerCtx, targetUrl, {
      environmentId: 'env-1',
    })) as { status: number; body: string };
    assert.equal(proxyFetchCalled, true);
    assert.equal(res.status, 200);
    assert.match(res.body, /proxy/);
  } finally {
    await new Promise<void>((r) => target.close(() => r()));
  }
});

void test('plugins/api/storage + events + process: 真实 SQLite 隔离、非法事件名与 sandbox 拒报外部 PID', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-papi-'));
  const hostDb = openDatabase(path.join(tmpDir, 'host.db'));
  const storage = new PluginStorage({ pluginId: 'com.test.plugin', dir: tmpDir, db: hostDb });
  await storage.load();
  try {
    const ctx = makeCapCtx({ storage, caller: 'ui' });
    await storageCapabilities['storage.kv.set']!.handler(ctx, 'k1', { v: 42 });
    assert.deepEqual(await storageCapabilities['storage.kv.get']!.handler(ctx, 'k1'), { v: 42 });
    storageCapabilities['storage.sql.exec']!.handler(ctx, 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    storageCapabilities['storage.sql.run']!.handler(ctx, 'INSERT INTO items (name) VALUES (?)', ['alpha']);
    const rows = storageCapabilities['storage.sql.query']!.handler(ctx, 'SELECT name FROM items') as Array<{
      name: string;
    }>;
    assert.equal(rows[0]?.name, 'alpha');
    assert.throws(() => storageCapabilities['storage.sql.query']!.handler(ctx, 'DELETE FROM items'), /SELECT|只读/);

    // cookie.copy 缺失 from 拒 BAD_REQUEST，所有 cookie 能力绑定 storage.cookie.port
    assert.equal(storageCapabilities['cookie.names']!.permission, 'storage.cookie.port');
    assert.equal(storageCapabilities['cookie.copy']!.permission, 'storage.cookie.port');
    assert.throws(() => storageCapabilities['cookie.copy']!.validate!(ctx, [{}]), /from/);

    // events: 合法子事件带 plugin.<id> 前缀，非法名拦截
    const recorded: Array<{ type: string; actor?: string }> = [];
    const evCtx = makeCapCtx({
      caller: 'ui',
      record: (type, _msg, actor) => recorded.push({ type, actor }),
    });
    const emitted = eventsCapabilities['events.emit']!.handler(evCtx, 'sync.done', 'ok') as {
      type: string;
      actor: string;
    };
    assert.equal(emitted.type, 'plugin.com.test.plugin.sync.done');
    assert.equal(emitted.actor, 'human');
    assert.throws(
      () => eventsCapabilities['events.emit']!.handler(evCtx, 'bad event!name', 'x'),
      (err: { code?: string }) => err.code === 'PLUGIN_EVENT_TYPE_INVALID',
    );

    // process: sandbox 禁调，host 允许
    assert.throws(
      () => processCapabilities['process.reportExternalPids']!.handler(makeCapCtx({ runtime: 'sandbox' }), [123]),
      (err: { code?: string }) => err.code === 'PLUGIN_RUNTIME_FORBIDDEN',
    );
    const accepted = await processCapabilities['process.reportExternalPids']!.handler(
      makeCapCtx({
        runtime: 'host',
        reportExternalPids: async () => ({ accepted: [1234], rejected: [] }),
      }),
      [1234],
    );
    assert.deepEqual(accepted, { accepted: [1234], rejected: [] });
  } finally {
    storage.close();
    hostDb.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

function createMinimalTarGz(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [entryPath, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(entryPath, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

void test('official-catalog: 真实 tgz 包 SHA-256 校验通过与篡改后硬拒', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-cat-'));
  try {
    const tgzBuf = createMinimalTarGz({
      'package/package.json': JSON.stringify({
        name: '@warren-test/official-sample',
        version: '1.0.0',
        warrenPlugin: {
          id: 'com.warren.sample',
          name: 'Sample',
          apiVersion: '1.0',
          runtime: 'sandbox',
          entry: 'index.js',
          permissions: [],
        },
      }),
      'package/index.js': 'export default {};\n',
    });
    const tgzPath = path.join(tmpDir, 'sample-1.0.0.tgz');
    await writeFile(tgzPath, tgzBuf);
    const goodSha = createHash('sha256').update(tgzBuf).digest('hex');

    await writeFile(
      path.join(tmpDir, 'official-catalog.json'),
      JSON.stringify({
        plugins: [
          {
            id: 'com.warren.sample',
            name: 'Sample',
            version: '1.0.0',
            apiVersion: '1.0',
            packageName: '@warren-test/official-sample',
            archiveFileName: 'sample-1.0.0.tgz',
            sha256: goodSha,
            bytes: tgzBuf.length,
            runtime: 'sandbox',
            permissions: [],
          },
        ],
      }),
      'utf8',
    );

    const catalog = await loadOfficialCatalog(tmpDir);
    assert.equal(catalog.length, 1);
    const preview = await previewOfficialPlugin('com.warren.sample', { catalogDir: tmpDir });
    assert.equal(preview.sha256Verified, true);
    assert.equal(preview.item.sha256, goodSha);

    // 篡改归档内容必须触发 sha256Verified === false & apiCompatible === false
    await writeFile(tgzPath, Buffer.concat([tgzBuf, Buffer.from('tamper')]));
    const tampered = await previewOfficialPlugin('com.warren.sample', { catalogDir: tmpDir });
    assert.equal(tampered.sha256Verified, false);
    assert.equal(tampered.apiCompatible, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
