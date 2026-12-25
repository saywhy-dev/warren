import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRpcClient, isMutatingRpcMethod as isCliMutatingRpcMethod } from '../bin/rpc-client.mjs';
import { closeDatabases, openDatabase } from '../src/main/db.ts';
import type { EnvironmentManager } from '../src/main/environments.ts';
import { PluginHost } from '../src/main/plugins/host.ts';
import {
  dispatchRpc,
  evaluateIncomingRpcProtocol,
  handleRpcRequestLine,
  RPC_REGISTRY,
  type DispatchDeps,
} from '../src/main/rpc/registry.ts';
import { isMutatingRpcMethod, MIN_COMPATIBLE_RPC_PROTOCOL, RPC_PROTOCOL_VERSION } from '../src/shared/rpc-protocol.ts';
import { createStubStore } from './helpers/plugin-host.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PACK_SCRIPT = path.join(REPO_ROOT, 'scripts', 'pack-official-plugins.mjs');
const CATALOG_DIR = path.join(REPO_ROOT, 'build', 'official-plugins');

function makeDeps(options: { dormant?: boolean } = {}) {
  const calls: string[] = [];
  const created: Array<Record<string, unknown>> = [];
  const manager = {
    list: () => [
      { id: 'env-1', status: 'running' },
      { id: 'env-2', status: 'dormant' },
    ],
    isDormant: () => Boolean(options.dormant),
    wake: (id: string) => {
      calls.push(`wake:${id}`);
      return true;
    },
    beginCommand: (id: string) => {
      calls.push(`begin:${id}`);
    },
    endCommand: (id: string) => {
      calls.push(`end:${id}`);
    },
    assertWritable: (id: string) => {
      calls.push(`assertWritable:${id}`);
    },
    create: (input: Record<string, unknown>) => {
      calls.push(`create:${String(input.id)}`);
      created.push(input);
      return { id: input.id, status: 'stopped', ...input };
    },
    controllerFor: () => ({
      navigate: async (url: string) => {
        calls.push(`navigate:${url}`);
        return { url };
      },
    }),
  };
  const plugins = {
    list: async () => [
      {
        id: 'com.warren.accounts',
        name: '账号管理',
        version: '0.2.0',
        enabled: true,
        status: 'running',
        settings: [{ key: 'apiKey', type: 'secret', value: '[REDACTED]', configured: true }],
      },
    ],
  };
  const deps: DispatchDeps & { appVersion?: string } = {
    manager: manager as never,
    store: { record: () => {}, get: () => undefined } as never,
    plugins: plugins as never,
    skillSourceDir: path.join(REPO_ROOT, 'skills'),
    appVersion: '0.3.5',
    isPackaged: false,
    quit: () => {},
  };
  return { deps, calls, created };
}

test('system.handshake 与 env.status 返回准确协议范围与无秘密摘要', async () => {
  assert.equal(RPC_REGISTRY['system.handshake']?.kind, 'read');
  assert.equal(RPC_REGISTRY['system.handshake']?.gate, 'none');
  assert.notEqual(RPC_REGISTRY['system.handshake']?.wake, true);

  const { deps, calls } = makeDeps({ dormant: true });
  const hs = (await dispatchRpc(deps, 'system.handshake', {
    clientProtocolVersion: RPC_PROTOCOL_VERSION,
  })) as {
    appVersion: string;
    rpcProtocolVersion: number;
    serverProtocolVersion: number;
    minCompatibleProtocol: number;
    minCompatibleClientProtocol: number;
    bundledSkillsVersion: string;
    installedPlugins: Array<Record<string, unknown>>;
    compatible: boolean;
  };
  assert.equal(hs.appVersion, '0.3.5');
  assert.equal(hs.rpcProtocolVersion, RPC_PROTOCOL_VERSION);
  assert.equal(hs.serverProtocolVersion, RPC_PROTOCOL_VERSION);
  assert.equal(hs.minCompatibleProtocol, MIN_COMPATIBLE_RPC_PROTOCOL);
  assert.equal(hs.minCompatibleClientProtocol, MIN_COMPATIBLE_RPC_PROTOCOL);
  assert.match(hs.bundledSkillsVersion, /^[0-9a-f]{64}$/);
  assert.equal(hs.compatible, true);
  assert.deepEqual(hs.installedPlugins, [
    { id: 'com.warren.accounts', name: '账号管理', version: '0.2.0', enabled: true, status: 'running' },
  ]);
  assert.equal(JSON.stringify(hs).includes('[REDACTED]'), false);
  assert.deepEqual(calls, []);

  const status = (await dispatchRpc(deps, 'env.status', {})) as {
    ok: boolean;
    appVersion: string;
    rpcProtocolVersion: number;
    minCompatibleProtocol: number;
    environments: { total: number; running: number; dormant: number };
  };
  assert.equal(status.ok, true);
  assert.equal(status.appVersion, '0.3.5');
  assert.equal(status.rpcProtocolVersion, RPC_PROTOCOL_VERSION);
  assert.equal(status.minCompatibleProtocol, MIN_COMPATIBLE_RPC_PROTOCOL);
  assert.deepEqual(status.environments, { total: 2, running: 1, dormant: 1 });
});

test('dispatchRpc 与 Unix Socket 协议门控：兼容放行、缺省兼容、不兼容写拦截且零副作用', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'warren-w5-main-rpc-'));
  const socketPath = path.join(dir, 'envd.sock');
  const runtimeFile = path.join(dir, 'runtime.json');
  const token = 'test-token-w5';
  const { deps, calls, created } = makeDeps({ dormant: true });

  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        void handleRpcRequestLine(deps, token, line).then((resp) => {
          if (!socket.destroyed) socket.write(JSON.stringify(resp) + '\n');
        });
      }
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    writeFileSync(runtimeFile, JSON.stringify({ socketPath, token }));

    // 1. 缺省 protocolVersion（旧版 v1 CLI）读写正常且响应顶层带协议版本
    const legacyResp = await handleRpcRequestLine(
      deps,
      token,
      JSON.stringify({ id: 'legacy-1', token, method: 'env.create', params: { id: 'legacy-env' } }),
    );
    assert.equal(legacyResp.ok, true);
    assert.equal(legacyResp.protocolVersion, RPC_PROTOCOL_VERSION);
    assert.equal(legacyResp.minCompatibleClientProtocol, MIN_COMPATIBLE_RPC_PROTOCOL);
    assert.equal(created.length, 1);

    // 2. 兼容 protocolVersion: 2 通过真实 Unix Socket 客户端读写正常
    const okClient = createRpcClient({ runtimeFile, clientProtocol: 2 });
    const createdByClient = (await okClient.call('env.create', { id: 'v2-env' })) as { id: string };
    assert.equal(createdByClient.id, 'v2-env');
    assert.equal(created.length, 2);

    // 3. 不兼容 protocolVersion: 99（服务端过旧）：只读仍可诊断并附警告，写操作零副作用拦截
    calls.length = 0;
    const hs99 = await handleRpcRequestLine(
      deps,
      token,
      JSON.stringify({
        id: 'hs-99',
        token,
        protocolVersion: 99,
        method: 'system.handshake',
        params: { clientProtocolVersion: 99 },
      }),
    );
    assert.equal(hs99.ok, true);
    assert.equal(hs99.protocolVersion, RPC_PROTOCOL_VERSION);
    assert.ok(hs99.protocolWarning);
    assert.equal((hs99.result as { compatible: boolean }).compatible, false);

    const list99 = await handleRpcRequestLine(
      deps,
      token,
      JSON.stringify({ id: 'list-99', token, protocolVersion: 99, method: 'env.list', params: {} }),
    );
    assert.equal(list99.ok, true);
    assert.ok(list99.protocolWarning);

    const status99 = await handleRpcRequestLine(
      deps,
      token,
      JSON.stringify({ id: 'status-99', token, protocolVersion: 99, method: 'env.status', params: {} }),
    );
    assert.equal(status99.ok, true);
    assert.ok(status99.protocolWarning);

    const methods99 = await handleRpcRequestLine(
      deps,
      token,
      JSON.stringify({ id: 'methods-99', token, protocolVersion: 99, method: 'rpc.methods', params: {} }),
    );
    assert.equal(methods99.ok, true);
    assert.ok(methods99.protocolWarning);

    for (const [method, params] of [
      ['env.create', { id: 'blocked-env' }],
      ['browser.navigate', { id: 'env-1', url: 'https://example.test/' }],
    ] as const) {
      const blocked = await handleRpcRequestLine(
        deps,
        token,
        JSON.stringify({ id: `blk-${method}`, token, protocolVersion: 99, method, params }),
      );
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error?.code, 'PROTOCOL_MISMATCH');
      assert.equal(blocked.error?.reason, 'server-too-old');
      assert.equal(blocked.protocolVersion, RPC_PROTOCOL_VERSION);
      assert.ok(blocked.error?.details?.hint);
    }
    assert.deepEqual(calls, [], 'PROTOCOL_MISMATCH 必须在 wake / beginCommand / assertWritable / handler 前拦截');
    assert.equal(created.length, 2);

    // 4. protocolVersion < minCompatibleClientProtocol：拦截 client-too-old（含无协议头旧 v1 客户端）
    calls.length = 0;
    const tooOld = await handleRpcRequestLine(
      deps,
      token,
      JSON.stringify({ id: 'old-1', token, protocolVersion: 1, method: 'env.create', params: { id: 'old-env' } }),
      { minCompatibleClientProtocol: 2 },
    );
    assert.equal(tooOld.ok, false);
    assert.equal(tooOld.error?.code, 'PROTOCOL_MISMATCH');
    assert.equal(tooOld.error?.reason, 'client-too-old');

    const headerlessBlockedCreate = await handleRpcRequestLine(
      deps,
      token,
      JSON.stringify({ id: 'hdrless-create', token, method: 'env.create', params: { id: 'hdrless-env' } }),
      { minCompatibleClientProtocol: 2 },
    );
    assert.equal(headerlessBlockedCreate.ok, false);
    assert.equal(headerlessBlockedCreate.error?.code, 'PROTOCOL_MISMATCH');
    assert.equal(headerlessBlockedCreate.error?.reason, 'client-too-old');

    const headerlessBlockedNav = await handleRpcRequestLine(
      deps,
      token,
      JSON.stringify({
        id: 'hdrless-nav',
        token,
        method: 'browser.navigate',
        params: { id: 'env-2', url: 'https://example.test/' },
      }),
      { minCompatibleClientProtocol: 2 },
    );
    assert.equal(headerlessBlockedNav.ok, false);
    assert.equal(headerlessBlockedNav.error?.code, 'PROTOCOL_MISMATCH');
    assert.equal(headerlessBlockedNav.error?.reason, 'client-too-old');
    assert.deepEqual(calls, [], '无协议头旧 v1 客户端发写请求必须在 wake 与 handler 前被拦截');

    const headerlessReadStatus = await handleRpcRequestLine(
      deps,
      token,
      JSON.stringify({ id: 'hdrless-status', token, method: 'env.status', params: {} }),
      { minCompatibleClientProtocol: 2 },
    );
    assert.equal(headerlessReadStatus.ok, true);
    assert.ok(headerlessReadStatus.protocolWarning);

    assert.equal(evaluateIncomingRpcProtocol(0).reason, 'invalid-protocol');
    assert.equal(evaluateIncomingRpcProtocol(2).compatible, true);

    // 5. 错误 token 仍返回 UNAUTHORIZED 且带协议版本元数据
    const unauth = await handleRpcRequestLine(
      deps,
      token,
      JSON.stringify({ id: 'bad-tok', token: 'wrong', method: 'env.list', params: {} }),
    );
    assert.equal(unauth.ok, false);
    assert.equal(unauth.error?.code, 'UNAUTHORIZED');
    assert.equal(unauth.protocolVersion, RPC_PROTOCOL_VERSION);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RPC_REGISTRY 与 READ_ONLY_RPC_METHODS 防漂移，且客户端拦无协议头旧 v1 服务端写请求', async () => {
  for (const [method, def] of Object.entries(RPC_REGISTRY)) {
    assert.equal(
      def.kind === 'read',
      !isMutatingRpcMethod(method),
      `src/shared/rpc-protocol.ts READ_ONLY_RPC_METHODS 与 RPC_REGISTRY[${method}].kind=${def.kind} 不一致`,
    );
    assert.equal(
      def.kind === 'read',
      !isCliMutatingRpcMethod(method),
      `bin/rpc-client.mjs READ_ONLY_RPC_METHODS 与 RPC_REGISTRY[${method}].kind=${def.kind} 不一致`,
    );
  }
  assert.equal(isMutatingRpcMethod('ping'), false);
  assert.equal(isMutatingRpcMethod('settings.get'), false);
  assert.equal(isMutatingRpcMethod('env.status'), false);
  assert.equal(isMutatingRpcMethod('rpc.methods'), false);
  assert.equal(isMutatingRpcMethod('browser.detectLoginFields'), false);
  assert.equal(isMutatingRpcMethod('plugin.readSkill'), false);
  assert.equal(isMutatingRpcMethod('browser.find'), true);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'warren-w5-old-server-'));
  const socketPath = path.join(dir, 'envd.sock');
  const runtimeFile = path.join(dir, 'runtime.json');
  const staleRuntimeFile = path.join(dir, 'runtime-stale.json');
  let oldServerWrites = 0;

  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const req = JSON.parse(buffer.slice(0, idx)) as { id: string; method: string };
        buffer = buffer.slice(idx + 1);
        if (req.method === 'env.create') oldServerWrites += 1;
        socket.write(JSON.stringify({ id: req.id, ok: true, result: { echoed: req.method } }) + '\n');
      }
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
    writeFileSync(runtimeFile, JSON.stringify({ socketPath, token: 'legacy-tok' }));
    writeFileSync(staleRuntimeFile, JSON.stringify({ socketPath, token: 'legacy-tok', rpcProtocolVersion: 2 }));

    // 1. 默认 minCompatibleServerProtocol: 1 时，无协议头 mock socket 兼容放行
    const compatClient = createRpcClient({ runtimeFile, clientProtocol: 2, minCompatibleServerProtocol: 1 });
    assert.deepEqual(await compatClient.call('env.create', { id: 'ok-legacy' }), { echoed: 'env.create' });
    assert.equal(oldServerWrites, 1);

    // 2. 新客户端要求 minCompatibleServerProtocol: 2，连无协议头旧 v1 服务端写请求必须在发包前被拦截
    oldServerWrites = 0;
    const strictClient = createRpcClient({ runtimeFile, clientProtocol: 2, minCompatibleServerProtocol: 2 });
    await assert.rejects(
      () => strictClient.call('env.create', { id: 'blocked' }),
      (err: Error & { code?: string; reason?: string }) => {
        assert.equal(err.code, 'PROTOCOL_MISMATCH');
        assert.equal(err.reason, 'server-too-old');
        return true;
      },
    );
    assert.equal(oldServerWrites, 0, 'server-too-old 必须在发写操作前拦截');

    // 3. runtime.json 虚标 v2 但服务端响应未带 protocolVersion 时，postCheck 亦触发 server-too-old
    const staleClient = createRpcClient({
      runtimeFile: staleRuntimeFile,
      clientProtocol: 2,
      minCompatibleServerProtocol: 2,
    });
    await assert.rejects(
      () => staleClient.call('env.create', { id: 'blocked-post' }),
      (err: Error & { code?: string; reason?: string }) => {
        assert.equal(err.code, 'PROTOCOL_MISMATCH');
        assert.equal(err.reason, 'server-too-old');
        return true;
      },
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin.uninstall RPC 返回完整 PluginUninstallResult', async () => {
  const { deps } = makeDeps();
  deps.plugins = {
    ...deps.plugins,
    uninstall: async () => ({
      removedCode: true,
      purgedData: false,
      restoredProxyEnvIds: ['env-1'],
      residualPaths: ['/tmp/locked.db'],
    }),
  } as never;
  const res = await dispatchRpc(deps, 'plugin.uninstall', { id: 'com.warren.whistle', purgeData: true });
  assert.deepEqual(res, {
    ok: true,
    removedCode: true,
    purgedData: false,
    restoredProxyEnvIds: ['env-1'],
    residualPaths: ['/tmp/locked.db'],
  });
});

test('Whistle 卸载代理恢复回调：仅还原被接管的本地端口，不碰用户外部代理与其他本地端口，且保留自定义 CA', async () => {
  execFileSync(process.execPath, [PACK_SCRIPT], { cwd: REPO_ROOT, stdio: 'pipe' });
  const root = mkdtempSync(path.join(os.tmpdir(), 'warren-w5-whistle-restore-'));
  const db = openDatabase(path.join(root, 'warren.db'));
  const updates: Array<{ id: string; proxy: string | null; trustedCa?: string | null }> = [];
  const envs = [
    {
      id: 'env-local-ip',
      storagePath: path.join(root, 'envs', 'env-local-ip'),
      proxy: 'http://127.0.0.1:18901',
      trustedCa: path.join(root, 'envs', 'env-local-ip', 'trusted-ca.pem'),
    },
    {
      id: 'env-localhost',
      storagePath: path.join(root, 'envs', 'env-localhost'),
      proxy: 'http://localhost:18902',
      trustedCa: '/tmp/rootCA.crt',
    },
    {
      id: 'env-custom-ca',
      storagePath: path.join(root, 'envs', 'env-custom-ca'),
      proxy: 'http://127.0.0.1:18901',
      trustedCa: '/tmp/corp-custom.pem',
    },
    {
      id: 'env-ext-proxy',
      storagePath: path.join(root, 'envs', 'env-ext-proxy'),
      proxy: 'http://proxy.corp.example:8080',
      trustedCa: '/tmp/corp.pem',
    },
    {
      id: 'env-other-local',
      storagePath: path.join(root, 'envs', 'env-other-local'),
      proxy: 'http://127.0.0.1:19999',
      trustedCa: null,
    },
  ];
  const fakeManager = {
    list: () => envs,
    update: async (id: string, patch: { proxy?: string | null; trustedCa?: string | null }) => {
      updates.push({
        id,
        proxy: patch.proxy ?? null,
        ...('trustedCa' in patch ? { trustedCa: patch.trustedCa ?? null } : {}),
      });
      const target = envs.find((item) => item.id === id);
      if (target) {
        if (patch.proxy !== undefined) target.proxy = patch.proxy ?? '';
        if (patch.trustedCa !== undefined) target.trustedCa = patch.trustedCa;
      }
      return target;
    },
  } as unknown as EnvironmentManager;

  const host = new PluginHost({
    root: path.join(root, 'plugins'),
    manager: fakeManager,
    store: createStubStore().store,
    db,
    appVersion: '0.3.5',
    officialCatalogDir: CATALOG_DIR,
    reconnectBaseMs: 0,
  });

  try {
    await host.load();
    await host.installOfficial('com.warren.whistle');
    db.prepare('INSERT OR REPLACE INTO plugin_values (plugin_id, scope, key, value) VALUES (?, ?, ?, ?)').run(
      'com.warren.whistle',
      'kv',
      'instances',
      JSON.stringify([
        { storage: 'dev-a', port: 18901 },
        { storage: 'dev-b', port: 18902 },
      ]),
    );
    const result = await host.uninstall('com.warren.whistle', { purgeData: false });
    assert.equal(result.removedCode, true);
    assert.deepEqual(result.restoredProxyEnvIds, ['env-local-ip', 'env-localhost', 'env-custom-ca']);
    assert.deepEqual(updates, [
      { id: 'env-local-ip', proxy: null, trustedCa: null },
      { id: 'env-localhost', proxy: null, trustedCa: null },
      { id: 'env-custom-ca', proxy: null },
    ]);
    assert.equal(envs.find((e) => e.id === 'env-custom-ca')?.trustedCa, '/tmp/corp-custom.pem');
    assert.equal(envs.find((e) => e.id === 'env-ext-proxy')?.proxy, 'http://proxy.corp.example:8080');
    assert.equal(envs.find((e) => e.id === 'env-ext-proxy')?.trustedCa, '/tmp/corp.pem');
    assert.equal(envs.find((e) => e.id === 'env-other-local')?.proxy, 'http://127.0.0.1:19999');
  } finally {
    await host.dispose();
    closeDatabases();
    rmSync(root, { recursive: true, force: true });
  }
});

test('IPC 路由与 package.json 脚本接线完整性', () => {
  const ipcRoutes = readFileSync(path.join(REPO_ROOT, 'src', 'main', 'ipc-routes.ts'), 'utf8');
  for (const channel of [
    'plugin:officialCatalog',
    'plugin:previewOfficial',
    'plugin:installOfficial',
    'app:cancelUpdate',
    'cli:launcherStatus',
    'cli:installLauncher',
    'cli:uninstallLauncher',
  ]) {
    assert.ok(ipcRoutes.includes(`'${channel}'`), `ipc-routes.ts 缺少通道 ${channel}`);
  }
  assert.ok(ipcRoutes.includes("broadcastPluginChanged('install')"));

  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.equal(pkg.scripts['pack:official-plugins'], 'node ./scripts/pack-official-plugins.mjs');
  assert.equal(pkg.scripts['check:official-plugins'], 'node ./scripts/pack-official-plugins.mjs --check');
  assert.equal(pkg.scripts['test:smoke-electron'], 'node ./scripts/verify/run-electron-smoke.mjs');
  assert.ok(pkg.scripts['bootstrap:all']?.includes('npm run build:account-manager && npm run pack:official-plugins'));
  assert.ok(pkg.scripts['verify:clean']?.includes('npm run bootstrap:all && npm run check'));
  assert.ok(pkg.scripts['check']?.includes('npm run check:official-plugins'));
});
