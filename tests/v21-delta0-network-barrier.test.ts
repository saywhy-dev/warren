import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { BrowserController } from '../src/main/browser/controller.ts';
import { fetchPage } from '../src/main/browser/escape.ts';
import { EnvLifecycle } from '../src/main/env/lifecycle.ts';
import { PageOps } from '../src/main/env/page-ops.ts';
import {
  fetchCachedFavicon,
  fetchFaviconAfterNetworkSync,
  flushDeferredWakeLoads,
  loadUrlAfterNetworkSync,
  reloadWithNetworkSync,
} from '../src/main/env/wake-sync.ts';
import { envRpcEndpoints } from '../src/main/rpc/env.ts';
import { dispatchRpc } from '../src/main/rpc/registry.ts';

function makeFakeWebContents() {
  const ee = new EventEmitter();
  let reloads = 0;
  let hardReloads = 0;
  let wentBack = 0;
  let wentForward = 0;
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const wc = Object.assign(ee, {
    id: 901,
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => 'https://example.test/start',
    getTitle: () => 'Start',
    reload: () => {
      reloads += 1;
    },
    reloadIgnoringCache: () => {
      hardReloads += 1;
    },
    navigationHistory: {
      canGoBack: () => true,
      canGoForward: () => true,
      goBack: () => {
        wentBack += 1;
      },
      goForward: () => {
        wentForward += 1;
      },
    },
    debugger: {
      isAttached: () => true,
      attach: () => undefined,
      detach: () => undefined,
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
        return {};
      },
    },
  });
  return {
    wc: wc as unknown as WebContents,
    getStats: () => ({ reloads, hardReloads, wentBack, wentForward, cdpCalls }),
  };
}

void test('env.wake RPC 与 dispatchRpc 在非 isDormant 在途/失败态均强制等待 ensureNetworkSynced', async () => {
  const order: string[] = [];
  let failSync = false;
  const manager = {
    isDormant: () => false,
    wake: (id: string) => {
      order.push(`wake:${id}`);
      return false;
    },
    get: (id: string) => ({ id, status: 'running' as const }),
    ensureNetworkSynced: async (id: string) => {
      await new Promise((r) => setTimeout(r, 10));
      order.push(`sync:${id}`);
      if (failSync) throw new Error('PROXY_SYNC_FAILED');
    },
    controllerFor: () => ({
      currentUrl: () => 'https://example.test',
      title: async () => 'ok',
      snapshot: async () => [],
    }),
  };

  // 1. env.wake 即使 wake() 返回 false（已被别处清 #dormant），仍必须 await ensureNetworkSynced
  const res = await envRpcEndpoints['env.wake'].handler({
    deps: { manager, store: { get: () => undefined } },
    params: { id: 'env-a' },
    str: () => 'env-a',
  } as never);
  assert.deepEqual(res, { ok: false });
  assert.deepEqual(order, ['wake:env-a', 'sync:env-a']);

  // 2. dispatchRpc 对 wake: true 且 running 环境无条件等待 ensureNetworkSynced；失败时阻断 handler
  order.length = 0;
  failSync = true;
  await assert.rejects(
    () =>
      dispatchRpc(
        {
          manager: manager as never,
          store: { get: () => undefined, record: () => undefined } as never,
          plugins: {} as never,
          isPackaged: false,
          quit: () => undefined,
        },
        'env.egress',
        { id: 'env-a' },
      ),
    /PROXY_SYNC_FAILED/,
  );
  assert.deepEqual(order, ['sync:env-a']);
});

void test('BrowserController / fetchPage / PageOps 在网络同步失败时硬拒导航与请求', async () => {
  const syncErr = () => Promise.reject(new Error('NETWORK_SYNC_BROKEN'));
  const fake = makeFakeWebContents();
  const controller = new BrowserController(fake.wc, {
    envId: 'env-b',
    tabId: 'tab-1',
    ensureNetworkSynced: syncErr,
  });

  await assert.rejects(() => controller.navigate('https://example.test/next'), /NETWORK_SYNC_BROKEN/);
  await assert.rejects(() => controller.reload(), /NETWORK_SYNC_BROKEN/);
  await assert.rejects(() => controller.hardReload(), /NETWORK_SYNC_BROKEN/);
  controller.goBack();
  controller.goForward();
  await new Promise((r) => setTimeout(r, 15));

  const stats = fake.getStats();
  assert.equal(stats.reloads, 0);
  assert.equal(stats.hardReloads, 0);
  assert.equal(stats.wentBack, 0);
  assert.equal(stats.wentForward, 0);
  assert.equal(
    stats.cdpCalls.some((c) => c.method === 'Page.navigate'),
    false,
  );

  // fetchPage 前置屏障拦截
  await assert.rejects(
    () =>
      fetchPage(
        {
          wc: fake.wc,
          ensureNetworkSynced: syncErr,
          record: () => undefined,
          send: async () => {
            throw new Error('SHOULD_NOT_REACH_EVAL');
          },
        } as never,
        'https://example.test/api',
      ),
    /NETWORK_SYNC_BROKEN/,
  );

  // PageOps.humanNavigate 与 reloadTab 前置屏障拦截
  let navDispatched = false;
  let tabReloaded = false;
  const pageOps = new PageOps({
    store: { domainPref: () => undefined, setDomainPref: () => ({}) as never, record: () => ({}) as never },
    getSpaceManager: () =>
      ({
        reload: () => {
          tabReloaded = true;
          return {} as never;
        },
      }) as never,
    getActiveSpace: () => 'person',
    getContainerRect: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    onGeometryChanged: () => undefined,
    ensureController: () =>
      ({
        navigate: async () => {
          navDispatched = true;
          return { url: 'https://example.test/next' };
        },
        reload: async () => {
          navDispatched = true;
          return { url: 'https://example.test' };
        },
        hardReload: async () => {
          navDispatched = true;
          return { url: 'https://example.test' };
        },
        goBack: () => {
          navDispatched = true;
        },
        goForward: () => {
          navDispatched = true;
        },
        navigationState: () => ({ url: 'https://example.test', canGoBack: true, canGoForward: true, loading: false }),
      }) as never,
    newTab: () => ({}) as never,
    inspectAt: () => undefined,
    leases: { assertHumanAgentWritable: () => undefined, canHumanNavigate: () => true },
    onChange: () => undefined,
    ensureNetworkSynced: syncErr,
  });

  pageOps.humanNavigate('env-b', { kind: 'goto', url: 'https://example.test/next' }, 'person');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(navDispatched, false);

  await assert.rejects(() => pageOps.reloadTab('env-b', 'person', 1), /NETWORK_SYNC_BROKEN/);
  assert.equal(tabReloaded, false);
});

void test('flushDeferredWakeLoads：同步失败时阻断首跳导航并触发回滚停机回调', async () => {
  let loaded = false;
  let rolledBack = false;
  const recorded: string[] = [];
  const fakeTab = {
    loadURL: () => {
      loaded = true;
    },
  };
  flushDeferredWakeLoads(
    'env-c',
    Promise.reject(new Error('SET_PROXY_BOOM')),
    [{ tab: fakeTab as never, url: 'https://example.test' }],
    () => true,
    (ev) => recorded.push(ev.type),
    () => {
      rolledBack = true;
    },
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(loaded, false);
  assert.equal(rolledBack, true);
  assert.deepEqual(recorded, ['environment.wakeNetworkSyncFailed']);

  // 已失效代际不触发回滚
  let staleRollback = false;
  flushDeferredWakeLoads(
    'env-c',
    Promise.reject(new Error('STALE_BOOM')),
    [],
    () => false,
    () => undefined,
    () => {
      staleRollback = true;
    },
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(staleRollback, false);
});

void test('loadUrlAfterNetworkSync 与 fetchFaviconAfterNetworkSync：同步前不发包且等待期间销毁必中止', async () => {
  // 1. 等待网络同步期间 wc 被销毁 -> 回调内复检 isDestroyed，绝不调用 loadURL
  let destroyed = false;
  let loadCalled = false;
  let releaseSync!: () => void;
  const syncGate = new Promise<void>((resolve) => {
    releaseSync = resolve;
  });
  loadUrlAfterNetworkSync(
    'https://example.test/page',
    () => syncGate,
    () => {
      if (destroyed) return Promise.resolve();
      loadCalled = true;
      return Promise.resolve();
    },
  );
  destroyed = true;
  releaseSync();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(loadCalled, false);

  // 1b. 等待网络同步失败时触发 onSyncFailed 回调（供 TabManager.reload 回退 loading: false）
  let syncFailedFired = false;
  loadUrlAfterNetworkSync(
    'https://example.test/page',
    () => Promise.reject(new Error('RELOAD_SYNC_FAIL')),
    () => {
      loadCalled = true;
      return Promise.resolve();
    },
    () => {
      syncFailedFired = true;
    },
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(loadCalled, false);
  assert.equal(syncFailedFired, true);

  // 2. fetchFaviconAfterNetworkSync：严格先完成 ensureNetworkSynced 再调 session.fetch
  const order: string[] = [];
  const iconResult = await fetchFaviconAfterNetworkSync('https://example.test/favicon.png', {
    ensureNetworkSynced: async () => {
      await new Promise((r) => setTimeout(r, 10));
      order.push('sync');
    },
    isDestroyed: () => false,
    fetch: async () => {
      order.push('fetch');
      return new Response(Uint8Array.from([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
    },
    maxBytes: 1024,
  });
  assert.deepEqual(order, ['sync', 'fetch']);
  assert.equal(iconResult.syncFailed, undefined);
  assert.equal(iconResult.dataUrl, `data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}`);

  // 3. fetchFaviconAfterNetworkSync：同步失败时 fail-closed 返回 syncFailed: true（不写入负缓存），严禁直连 fetch
  let escapedFetch = false;
  const failedResult = await fetchFaviconAfterNetworkSync('https://example.test/favicon.png', {
    ensureNetworkSynced: async () => {
      throw new Error('SYNC_FAILED');
    },
    isDestroyed: () => false,
    fetch: async () => {
      escapedFetch = true;
      return new Response(Uint8Array.from([1]), { status: 200, headers: { 'content-type': 'image/png' } });
    },
    maxBytes: 1024,
  });
  assert.equal(escapedFetch, false);
  assert.deepEqual(failedResult, { dataUrl: undefined, syncFailed: true });

  // 4. fetchFaviconAfterNetworkSync：等待同步期间 TabManager 销毁 -> 不调 fetch
  let managerDestroyed = false;
  let fetchAfterDestroy = false;
  const aborted = await fetchFaviconAfterNetworkSync('https://example.test/favicon.png', {
    ensureNetworkSynced: async () => {
      await new Promise((r) => setTimeout(r, 5));
      managerDestroyed = true;
    },
    isDestroyed: () => managerDestroyed,
    fetch: async () => {
      fetchAfterDestroy = true;
      return new Response(Uint8Array.from([1]), { status: 200, headers: { 'content-type': 'image/png' } });
    },
    maxBytes: 1024,
  });
  assert.equal(fetchAfterDestroy, false);
  assert.deepEqual(aborted, { dataUrl: undefined });

  // 5. fetchCachedFavicon：网络同步失败时不写入负缓存，代理恢复后重试成功
  const cache = new Map<string, string | undefined>();
  let failNextSync = true;
  let fetchCalls = 0;
  const first = await fetchCachedFavicon(cache, 'https://example.test/retry.png', {
    ensureNetworkSynced: async () => {
      if (failNextSync) throw new Error('PROXY_DOWN');
    },
    isDestroyed: () => false,
    fetch: async () => {
      fetchCalls += 1;
      return new Response(Uint8Array.from([7, 8]), { status: 200, headers: { 'content-type': 'image/png' } });
    },
    maxBytes: 1024,
    maxCache: 8,
  });
  assert.equal(first, undefined);
  assert.equal(fetchCalls, 0);
  assert.equal(cache.has('https://example.test/retry.png'), false, '同步失败不得写入负缓存');

  failNextSync = false;
  const retried = await fetchCachedFavicon(cache, 'https://example.test/retry.png', {
    ensureNetworkSynced: async () => undefined,
    isDestroyed: () => false,
    fetch: async () => {
      fetchCalls += 1;
      return new Response(Uint8Array.from([7, 8]), { status: 200, headers: { 'content-type': 'image/png' } });
    },
    maxBytes: 1024,
    maxCache: 8,
  });
  assert.equal(fetchCalls, 1);
  assert.equal(retried, `data:image/png;base64,${Buffer.from([7, 8]).toString('base64')}`);
  assert.equal(cache.get('https://example.test/retry.png'), retried);
});

void test('reloadWithNetworkSync：同步失败回退 onSyncFailed、等待期销毁中止、hard/soft 分支精确分发', async () => {
  let reloads = 0;
  let hardReloads = 0;
  let failed = 0;

  reloadWithNetworkSync({
    url: 'https://example.test/a',
    ensureNetworkSynced: () => Promise.resolve(),
    isDestroyed: () => false,
    reload: () => {
      reloads += 1;
    },
    reloadIgnoringCache: () => {
      hardReloads += 1;
    },
    onSyncFailed: () => {
      failed += 1;
    },
  });
  reloadWithNetworkSync({
    url: 'https://example.test/b',
    ensureNetworkSynced: () => Promise.resolve(),
    isDestroyed: () => false,
    hard: true,
    reload: () => {
      reloads += 1;
    },
    reloadIgnoringCache: () => {
      hardReloads += 1;
    },
    onSyncFailed: () => {
      failed += 1;
    },
  });
  let destroyedDuringSync = false;
  let release!: () => void;
  reloadWithNetworkSync({
    url: 'https://example.test/c',
    ensureNetworkSynced: () =>
      new Promise<void>((r) => {
        release = r;
      }),
    isDestroyed: () => destroyedDuringSync,
    reload: () => {
      reloads += 1;
    },
    reloadIgnoringCache: () => {
      hardReloads += 1;
    },
    onSyncFailed: () => {
      failed += 1;
    },
  });
  destroyedDuringSync = true;
  release();
  reloadWithNetworkSync({
    url: 'https://example.test/d',
    ensureNetworkSynced: () => Promise.reject(new Error('SYNC_ERR')),
    isDestroyed: () => false,
    reload: () => {
      reloads += 1;
    },
    reloadIgnoringCache: () => {
      hardReloads += 1;
    },
    onSyncFailed: () => {
      failed += 1;
    },
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reloads, 1);
  assert.equal(hardReloads, 1);
  assert.equal(failed, 1);
});

void test('EnvLifecycle.wake 完整保留 wake-sync 屏障与失败自动 stop(wake-network-sync-failed) 回滚', async () => {
  let rejectSync!: (err: Error) => void;
  const syncPromise = new Promise<void>((_resolve, reject) => {
    rejectSync = reject;
  });
  const loadedUrls: string[] = [];
  const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const recorded: string[] = [];
  const cfg = {
    id: 'wake-barrier',
    name: 'wake-barrier',
    storagePath: '/tmp/wake-barrier',
    createdBy: 'human' as const,
    headed: false,
    order: 0,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
  };

  const lifecycle = new EnvLifecycle({
    store: {
      create: () => {
        throw new Error('unused');
      },
      remove: () => {},
      update: () => cfg,
      configFor: (id: string) => (id === 'wake-barrier' ? cfg : undefined),
      runningSnapshot: () => ({ running: [], dormant: ['wake-barrier'] }),
      saveRunning: () => {},
      tabsFor: () => [{ space: 'person' as const, url: 'https://deferred.test/home', active: true }],
      saveTabs: () => {},
      record: (e: { type: string }) => {
        recorded.push(e.type);
        return e;
      },
    } as never,
    prepareSession: async () => ({ session: {} as never, trustedCa: undefined }),
    prepareWakeSession: () => ({ session: {} as never, trustedCa: undefined }),
    ensureNetworkSynced: () => syncPromise,
    clearStorageData: async () => {},
    dropNet: () => {},
    wireDownloads: () => {},
    attachSessionTelemetry: () => {},
    detachNet: () => {},
    detachTelemetry: () => {},
    isNetBusy: () => false,
    createSpaceManager: (id, space) => {
      const items: Array<{
        id: string;
        space: 'person' | 'agent';
        url: string;
        active: boolean;
        sleeping: boolean;
        loading: boolean;
        audible: boolean;
        muted: boolean;
        title: string;
        createdAt: string;
      }> = [];
      let activeId: string | undefined;
      return {
        get size() {
          return items.length;
        },
        get activeId() {
          return activeId;
        },
        list: () => items.map((t) => ({ ...t, active: t.id === activeId })),
        create: (opts: { url?: string; deferLoad?: boolean } = {}) => {
          const tabId = `${id}-${space}-1`;
          items.push({
            id: tabId,
            space,
            title: '',
            url: opts.url ?? '',
            active: true,
            sleeping: false,
            loading: false,
            audible: false,
            muted: false,
            createdAt: '',
          });
          activeId = tabId;
          return {
            id: tabId,
            loadURL: (u: string) => {
              loadedUrls.push(u);
            },
          } as never;
        },
        detach: () => {},
        destroy: () => {
          items.length = 0;
        },
      } as never;
    },
    newTabUrl: () => 'warren://newtab',
    decorate: (env) => env,
    selectEnv: () => {},
    clearSelectedIf: () => {},
    getSelectedId: () => undefined,
    hasLiveLease: () => false,
    clearLeaseAndShield: () => {},
    closeEnvDevTools: () => {},
    destroyAllDevTools: () => {},
    onChange: () => {},
    emitBusEvent: (type, _envId, payload) => {
      emitted.push({ type, payload });
    },
    maxRunning: 4,
    idleMs: 0,
  });

  assert.equal(lifecycle.wake('wake-barrier'), true);
  assert.equal(lifecycle.isRunning('wake-barrier'), true);
  assert.deepEqual(loadedUrls, [], '网络同步未完成前绝不发起首跳 loadURL');

  rejectSync(new Error('WAKE_SYNC_TIMEOUT'));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(loadedUrls, [], '网络同步失败后严禁释放首跳 loadURL');
  assert.equal(lifecycle.isRunning('wake-barrier'), false, '网络同步失败后必须自动回滚停机');
  assert.ok(recorded.includes('environment.wakeNetworkSyncFailed'));
  assert.ok(
    emitted.some(
      (e) =>
        e.type === 'env.status' && e.payload.status === 'stopped' && e.payload.reason === 'wake-network-sync-failed',
    ),
  );
  lifecycle.shutdown();
});
