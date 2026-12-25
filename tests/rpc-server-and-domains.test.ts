import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow, WebContents } from 'electron';
import { isAuthorizedShellSender, registerIpcRoutes } from '../src/main/ipc-routes.ts';
import { RpcServer } from '../src/main/rpc.ts';
import { netRpcEndpoints } from '../src/main/rpc/net.ts';
import { pluginRpcEndpoints } from '../src/main/rpc/plugin.ts';
import { storageRpcEndpoints } from '../src/main/rpc/storage.ts';
import { Store } from '../src/main/store.ts';
import type { RpcContext } from '../src/main/rpc/types.ts';
import { RPC_PROTOCOL_VERSION } from '../src/shared/rpc-protocol.ts';
import type { OverlayHost } from '../src/main/ui/overlay-host.ts';
import type { PopoverHost } from '../src/main/ui/popover-host.ts';
import type { TooltipHost } from '../src/main/ui/tooltip-host.ts';

function sendRpcLine(socketPath: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath, () => {
      client.write(JSON.stringify(payload) + '\n');
    });
    let buf = '';
    client.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        client.end();
        resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      }
    });
    client.on('error', reject);
  });
}

void test('RpcServer: 真实 UNIX envd.sock 0600 权限、错误 token 拒 UNAUTHORIZED、协议不匹配与断线 AbortSignal', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-rpc-'));
  const store = new Store(tmpDir);
  await store.load();
  let abortedObserved = false;
  let resolveAbort!: () => void;
  const abortedPromise = new Promise<void>((r) => {
    resolveAbort = r;
  });

  const fakePlugins = {
    list: async () => [{ id: 'p-1', name: 'One' }],
    install: async (_src: string, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) {
        opts.signal.addEventListener('abort', () => {
          abortedObserved = true;
          resolveAbort();
        });
      }
      await new Promise((r) => setTimeout(r, 1500));
      return { id: 'p-1' };
    },
  };
  const fakeManager = {
    list: () => [],
    listGroups: () => [],
    ensureReady: async () => undefined,
  };

  const server = new RpcServer(fakeManager as never, store, {
    plugins: fakePlugins as never,
    appVersion: '0.3.5',
    isPackaged: false,
    runtimeDir: tmpDir,
    homeDir: tmpDir,
  });

  try {
    await server.listen();
    const sockStat = await stat(server.socketPath);
    assert.equal(sockStat.mode & 0o777, 0o600, 'envd.sock 权限必须为 0600');
    const rtStat = await stat(server.runtimeFile);
    assert.equal(rtStat.mode & 0o777, 0o600, 'runtime.json 权限必须为 0600');

    const rt = JSON.parse(await readFile(server.runtimeFile, 'utf8')) as {
      token: string;
      rpcProtocolVersion: number;
    };
    assert.equal(rt.rpcProtocolVersion, RPC_PROTOCOL_VERSION);

    // 1. 错误 token → UNAUTHORIZED
    const unauth = await sendRpcLine(server.socketPath, {
      id: '1',
      token: 'wrong-token',
      method: 'plugin.list',
      protocolVersion: RPC_PROTOCOL_VERSION,
    });
    assert.equal(unauth.ok, false);
    assert.equal((unauth.error as { code?: string })?.code, 'UNAUTHORIZED');

    // 2. 协议版本不匹配：只读方法带 protocolWarning，写方法拒 PROTOCOL_MISMATCH
    const mismatchRead = await sendRpcLine(server.socketPath, {
      id: '2a',
      token: rt.token,
      method: 'plugin.list',
      protocolVersion: 999999,
    });
    assert.equal(mismatchRead.ok, true);
    assert.match(
      typeof mismatchRead.protocolWarning === 'string' ? mismatchRead.protocolWarning : '',
      /协议|protocol/i,
    );

    const mismatchWrite = await sendRpcLine(server.socketPath, {
      id: '2b',
      token: rt.token,
      method: 'plugin.install',
      params: { source: 'path:/tmp/none' },
      protocolVersion: 999999,
    });
    assert.equal(mismatchWrite.ok, false);
    assert.equal((mismatchWrite.error as { code?: string })?.code, 'PROTOCOL_MISMATCH');

    // 3. 合法请求成功
    const okRes = await sendRpcLine(server.socketPath, {
      id: '3',
      token: rt.token,
      method: 'plugin.list',
      protocolVersion: RPC_PROTOCOL_VERSION,
    });
    assert.equal(okRes.ok, true);
    assert.equal((okRes.result as Array<{ id: string }>)[0]?.id, 'p-1');

    // 4. 客户端中途断线触发 AbortSignal
    const client = net.createConnection(server.socketPath);
    await new Promise<void>((r) => client.once('connect', r));
    client.write(
      JSON.stringify({
        id: '4',
        token: rt.token,
        method: 'plugin.install',
        params: { source: 'path:/tmp/none' },
        protocolVersion: RPC_PROTOCOL_VERSION,
      }) + '\n',
    );
    await new Promise((r) => setTimeout(r, 30));
    client.destroy();
    await Promise.race([
      abortedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('AbortSignal 未在断开后触发')), 1000)),
    ]);
    assert.equal(abortedObserved, true);
  } finally {
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

function makeRpcCtx(
  store: Store,
  params: Record<string, unknown>,
  overrides: Partial<RpcContext['deps']> = {},
): RpcContext {
  const manager = {
    netRules: () => ({ rules: [], recording: false, replaying: false }),
    netHits: () => [],
    netBody: () => ({ body: 'ok' }),
    netAddRule: (_id: string, rule: unknown) => ({ id: 'r1', rule }),
    netSetRuleEnabled: (_id: string, ruleId: string, enabled: boolean) => ({ ruleId, enabled }),
    netRemoveRule: () => true,
    netPassthrough: () => ({ id: 'pt1' }),
    netRecord: () => ({ recording: true }),
    netReplay: () => ({ replaying: true }),
  };
  const plugins = {
    list: async () => [],
    install: async (src: string, opts: unknown) => ({ src, opts }),
    update: async (id: string, opts: unknown) => ({ id, opts }),
    enable: async (id: string) => ({ id, enabled: true }),
    disable: async () => undefined,
    uninstall: async () => ({ removed: true }),
    grant: async (id: string) => ({ id }),
    revoke: async (id: string) => ({ id }),
  };
  return {
    params,
    connectionKey: 'conn-1',
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 5_000,
    deps: {
      manager: manager as never,
      store,
      plugins: plugins as never,
      isPackaged: false,
      allowWindowCommands: false,
      quit: () => undefined,
      ...overrides,
    },
    str: (k: string) => (typeof params[k] === 'string' ? params[k] : ''),
    optStr: (k: string) => (typeof params[k] === 'string' ? (params[k] as string) : undefined),
    num: (k: string) => (typeof params[k] === 'number' ? (params[k] as number) : undefined),
    reqNum: (k: string) => Number(params[k]),
  } as RpcContext;
}

void test('rpc domains: plugin / net / storage 端点直测与 forbidden 参数拒绝', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-rpcdom-'));
  const store = new Store(tmpDir);
  await store.load();
  try {
    // plugin domain forbids displaySource & stagedSource on agent-rpc
    assert.throws(
      () =>
        pluginRpcEndpoints['plugin.install']!.handler(
          makeRpcCtx(store, { source: 'path:/tmp/x', displaySource: 'spoofed' }),
        ),
      (err: { code?: string }) => err.code === 'PLUGIN_PARAM_FORBIDDEN',
    );
    assert.throws(
      () => pluginRpcEndpoints['plugin.update']!.handler(makeRpcCtx(store, { id: 'p1', stagedSource: '/tmp/evil' })),
      (err: { code?: string }) => err.code === 'PLUGIN_PARAM_FORBIDDEN',
    );
    const uninstallRes = await pluginRpcEndpoints['plugin.uninstall']!.handler(
      makeRpcCtx(store, { id: 'p1', purgeData: false }),
    );
    assert.equal((uninstallRes as { ok: boolean }).ok, true);

    // net domain
    assert.equal(
      (
        (await netRpcEndpoints['net.rule.remove']!.handler(makeRpcCtx(store, { id: 'e1', ruleId: 'r1' }))) as {
          removed: boolean;
        }
      ).removed,
      true,
    );
    assert.equal(
      (
        (await netRpcEndpoints['net.record']!.handler(makeRpcCtx(store, { id: 'e1', action: 'start' }))) as {
          recording: boolean;
        }
      ).recording,
      true,
    );

    // storage domain (real SQLite!)
    await storageRpcEndpoints['notes.set']!.handler(
      makeRpcCtx(store, { site: 'https://Example.TEST/path', content: 'remember step 1' }),
    );
    await storageRpcEndpoints['notes.append']!.handler(
      makeRpcCtx(store, { site: 'example.test/path', text: 'step 2' }),
    );
    const note = (await storageRpcEndpoints['notes.get']!.handler(
      makeRpcCtx(store, { site: 'example.test/path' }),
    )) as { content: string };
    assert.match(note.content, /remember step 1/);
    assert.match(note.content, /step 2/);
    assert.equal(((await storageRpcEndpoints['notes.list']!.handler(makeRpcCtx(store, {}))) as unknown[]).length, 1);
    assert.equal(
      (
        (await storageRpcEndpoints['notes.rm']!.handler(makeRpcCtx(store, { site: 'example.test/path' }))) as {
          removed: boolean;
        }
      ).removed,
      true,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('ipc-routes + ipc-update-routes: isAuthorizedShellSender 与未授权 sender 拦截', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-ipc-'));
  const store = new Store(tmpDir);
  await store.load();
  try {
    const mainWc = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }) as unknown as WebContents;
    const overlayWc = Object.assign(new EventEmitter(), { id: 2, isDestroyed: () => false }) as unknown as WebContents;
    const popoverWc = Object.assign(new EventEmitter(), { id: 3, isDestroyed: () => false }) as unknown as WebContents;
    const tooltipWc = Object.assign(new EventEmitter(), { id: 4, isDestroyed: () => false }) as unknown as WebContents;
    const rogueWc = Object.assign(new EventEmitter(), { id: 99, isDestroyed: () => false }) as unknown as WebContents;

    const mainWin = {
      webContents: mainWc,
      isDestroyed: () => false,
      setBackgroundColor: () => undefined,
    } as unknown as BrowserWindow;
    const overlayHost = { webContents: overlayWc } as unknown as OverlayHost;
    const popoverHost = { isOwnedWebContents: (wc: WebContents) => wc === popoverWc } as unknown as PopoverHost;
    const tooltipHost = { webContents: tooltipWc, hideAll: () => undefined } as unknown as TooltipHost;

    assert.equal(isAuthorizedShellSender(mainWc, mainWin, overlayHost, popoverHost, tooltipHost), true);
    assert.equal(isAuthorizedShellSender(overlayWc, mainWin, overlayHost, popoverHost, tooltipHost), true);
    assert.equal(isAuthorizedShellSender(popoverWc, mainWin, overlayHost, popoverHost, tooltipHost), true);
    assert.equal(isAuthorizedShellSender(tooltipWc, mainWin, overlayHost, popoverHost, tooltipHost), true);
    assert.equal(isAuthorizedShellSender(rogueWc, mainWin, overlayHost, popoverHost, tooltipHost), false);

    const handlers = new Map<string, (event: { sender: WebContents }, ...args: unknown[]) => unknown>();
    registerIpcRoutes({
      getWindow: () => mainWin,
      getOverlayHost: () => overlayHost,
      getPopoverHost: () => popoverHost,
      getTooltipHost: () => tooltipHost,
      getManager: () =>
        ({
          list: () => [],
          hasRunningEnvironments: () => false,
          hasActiveAgentLease: () => false,
          windowSurfaceState: () => ({}),
        }) as never,
      getPlugins: () =>
        ({
          list: async () => [],
          issueCapabilityTokens: (_id: number, items: unknown[]) => items,
          revokeCapabilityTokensForWebContents: () => undefined,
        }) as never,
      store,
      homeDir: tmpDir,
      coreDir: tmpDir,
      skillSourceDir: () => tmpDir,
      getWorkspaceSnapshot: () => ({}) as never,
      broadcastAppInvalidated: () => undefined,
      broadcastPluginChanged: () => undefined,
      runtime: {
        app: { isPackaged: false, getVersion: () => '0.3.5' },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        ipcMain: {
          handle: (ch, fn) => {
            handlers.set(ch, fn as never);
          },
          on: (() => undefined) as never,
        },
        nativeTheme: { themeSource: 'dark', shouldUseDarkColors: true },
        shell: { openPath: async () => '', showItemInFolder: () => undefined },
      },
    });

    assert.ok(handlers.has('env:list'));
    assert.ok(handlers.has('app:updateStatus'), 'ipc-update-routes 必须同步注册 app:updateStatus');
    assert.throws(() => handlers.get('env:list')!({ sender: rogueWc }), /unauthorized sender/);
    assert.deepEqual(handlers.get('env:list')!({ sender: mainWc }), []);
    assert.throws(() => handlers.get('system:relaunchSafeMode')!({ sender: popoverWc }), /unauthorized sender/);
    assert.throws(() => handlers.get('app:updateStatus')!({ sender: rogueWc }), /unauthorized sender/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
