import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { BrowserController } from '../src/main/browser/controller.ts';
import { fetchPage } from '../src/main/browser/escape.ts';
import { PageOps } from '../src/main/env/page-ops.ts';
import { flushDeferredWakeLoads } from '../src/main/env/wake-sync.ts';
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
