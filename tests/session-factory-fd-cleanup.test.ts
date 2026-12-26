import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Session } from 'electron';
import { closeDatabases } from '../src/main/db.ts';
import { EnvLifecycle } from '../src/main/env/lifecycle.ts';
import { EnvSessionFactory } from '../src/main/env/session-factory.ts';
import { lookupSessionProxyUrl } from '../src/main/env/session-net-fetch-core.ts';
import { NetInterceptor } from '../src/main/net/interceptor.ts';
import { Store } from '../src/main/store.ts';

void test('CF-P1-05: NetInterceptor.detach 先执行 http/https unhandle 再清空 session，且不吞 TypeError', () => {
  const ops: string[] = [];
  const ses = {
    protocol: {
      handle(scheme: string) {
        ops.push(`handle:${scheme}`);
      },
      unhandle(scheme: string) {
        ops.push(`unhandle:${scheme}`);
      },
    },
  } as unknown as Session;

  const interceptor = new NetInterceptor(() => {});
  interceptor.addRule({ match: { url: '*/mock*' }, action: { type: 'mock', status: 200, body: 'ok' } });
  interceptor.attach(ses);
  assert.deepEqual(ops, ['handle:http', 'handle:https']);

  interceptor.detach();
  assert.deepEqual(ops, ['handle:http', 'handle:https', 'unhandle:http', 'unhandle:https']);

  // TypeError 严禁被 ignoreExpectedCleanupError 静默吞掉
  const brokenSes = {
    protocol: {
      handle() {},
      unhandle() {
        throw new TypeError('protocol API misuse');
      },
    },
  } as unknown as Session;
  const interceptor2 = new NetInterceptor(() => {});
  interceptor2.addRule({ match: { url: '*/mock*' }, action: { type: 'mock', status: 200, body: 'ok' } });
  interceptor2.attach(brokenSes);
  assert.throws(() => interceptor2.detach(), TypeError);
});

void test('CF-P1-14: EnvSessionFactory.remove 完整释放协议/WeakMap/连接/缓存/句柄并保留 ENV_REMOVE_FAILED 契约', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-fd-rm-'));
  const prevHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = dir;
  const store = new Store(path.join(dir, 'core'));
  await store.load();
  try {
    const ops: string[] = [];
    let failClearStorage = false;
    const fakeSes = {
      getUserAgent: () => 'Mozilla/5.0 Chrome/130.0.0.0',
      setUserAgent() {},
      setPermissionRequestHandler() {},
      setCertificateVerifyProc() {},
      setProxy: async () => {},
      closeAllConnections: async () => {
        ops.push('closeAllConnections');
      },
      clearCache: async () => {
        ops.push('clearCache');
      },
      clearAuthCache: async () => {
        ops.push('clearAuthCache');
      },
      clearStorageData: async () => {
        ops.push('clearStorageData');
        if (failClearStorage) throw new Error('disk locked');
      },
      flushStorageData: () => {
        ops.push('flushStorageData');
      },
      protocol: {
        handle: (s: string) => ops.push(`handle:${s}`),
        unhandle: (s: string) => ops.push(`unhandle:${s}`),
      },
    } as unknown as Session;

    const factory = new EnvSessionFactory({
      store,
      onChange: () => {},
      sessionFromPath: () => fakeSes,
    });
    store.create({ id: 'rm1', name: 'RM1', proxy: 'http://u:[REDACTED]@127.0.0.1:8899' });
    const ses = factory.sessionOf('rm1');
    assert.equal(factory.envIdForSession(ses), 'rm1');
    assert.equal(lookupSessionProxyUrl(ses), 'http://u:[REDACTED]@127.0.0.1:8899');

    ops.length = 0;
    const rm1Res = await factory.remove('rm1', { purgeData: true });
    assert.deepEqual(rm1Res, { pooled: true });
    assert.deepEqual(ops, [
      'unhandle:warren',
      'closeAllConnections',
      'clearCache',
      'clearAuthCache',
      'clearStorageData',
      'flushStorageData',
    ]);
    assert.equal(factory.existingSession('rm1'), undefined);
    assert.equal(factory.envIdForSession(ses), undefined);
    assert.equal(lookupSessionProxyUrl(ses), undefined);

    // 新建空白环境复用已清洗的槽位，且持久化更新 storage_path
    store.create({ id: 'rm-reuse', name: 'Reuse' });
    const reusedSes = factory.sessionOf('rm-reuse');
    assert.equal(reusedSes, ses);
    assert.equal(factory.envIdForSession(reusedSes), 'rm-reuse');
    assert.equal(store.configFor('rm-reuse')?.storagePath, store.storagePathFor('rm1'));
    await factory.remove('rm-reuse', { purgeData: true });

    // clearStorageData 失败仍须记录 environment.removeFailed 并抛 ENV_REMOVE_FAILED
    store.create({ id: 'rm2', name: 'RM2' });
    factory.sessionOf('rm2');
    failClearStorage = true;
    await assert.rejects(
      () => factory.remove('rm2', { purgeData: true }),
      (err: Error & { code?: string }) => err.code === 'ENV_REMOVE_FAILED',
    );
    const events = store.eventsPage({ envId: 'rm2' }).events;
    assert.ok(events.some((e) => e.type === 'environment.removeFailed'));
    assert.equal(factory.existingSession('rm2'), undefined);
    factory.dispose();
  } finally {
    closeDatabases();
    process.env.WARREN_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('CF-P1-14: EnvLifecycle.remove 严格在 dropNet/clearTelemetry 之后、store.remove 之前调 removeSession', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-lc-rm-'));
  const store = new Store(path.join(dir, 'core'));
  await store.load();
  try {
    const order: string[] = [];
    const origRemove = store.remove;
    const lc = new EnvLifecycle({
      store: {
        create: store.create,
        update: store.update,
        configFor: store.configFor,
        runningSnapshot: store.runningSnapshot,
        saveRunning: store.saveRunning,
        tabsFor: store.tabsFor,
        saveTabs: store.saveTabs,
        record: (ev) => store.record(ev),
        remove: (id: string) => {
          order.push(`store.remove:${id}`);
          origRemove(id);
        },
      },
      prepareSession: async () => ({ session: {} as Session, trustedCa: undefined }),
      prepareWakeSession: () => ({ session: {} as Session, trustedCa: undefined }),
      clearStorageData: async () => {
        order.push('clearStorageData');
      },
      removeSession: async (id, opts) => {
        order.push(`removeSession:${id}:${String(opts?.purgeData)}`);
      },
      dropNet: (id) => order.push(`dropNet:${id}`),
      clearTelemetry: (id) => order.push(`clearTelemetry:${id}`),
      wireDownloads: () => {},
      attachSessionTelemetry: () => {},
      detachNet: () => {},
      detachTelemetry: () => {},
      isNetBusy: () => false,
      createSpaceManager: () => ({}) as never,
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
      emitBusEvent: () => {},
    });

    store.create({ id: 'seq1', name: 'Seq' });
    await lc.remove('seq1');
    const dropIdx = order.indexOf('dropNet:seq1');
    const telIdx = order.indexOf('clearTelemetry:seq1');
    const rmSesIdx = order.indexOf('removeSession:seq1:true');
    const storeIdx = order.indexOf('store.remove:seq1');
    assert.ok(dropIdx >= 0 && telIdx > dropIdx && rmSesIdx > telIdx && storeIdx > rmSesIdx, order.join(' -> '));
    assert.equal(order.includes('clearStorageData'), false);
    lc.shutdown();
  } finally {
    closeDatabases();
    rmSync(dir, { recursive: true, force: true });
  }
});
