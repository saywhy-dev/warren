import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Session } from 'electron';
import { clearDownloads, listDownloads, wireDownloads, unwireDownloads } from '../src/main/browser/downloads.ts';
import { EnvPending } from '../src/main/browser/pending.ts';
import { closeDatabases } from '../src/main/db.ts';
import { EnvLifecycle } from '../src/main/env/lifecycle.ts';
import { EnvSessionFactory } from '../src/main/env/session-factory.ts';
import { lookupSessionProxyUrl } from '../src/main/env/session-net-fetch-core.ts';
import { hasPersistedSessionData, resetSessionForPool } from '../src/main/env/session-pool.ts';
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
    store.remove('rm1');

    // 新建空白环境复用已清洗的槽位，且持久化更新 storage_path
    store.create({ id: 'rm-reuse', name: 'Reuse' });
    const reusedSes = factory.sessionOf('rm-reuse');
    assert.equal(reusedSes, ses);
    assert.equal(factory.envIdForSession(reusedSes), 'rm-reuse');
    assert.equal(store.configFor('rm-reuse')?.storagePath, store.storagePathFor('rm1'));
    await factory.remove('rm-reuse', { purgeData: true });
    store.remove('rm-reuse');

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

function createFakeDownloadItem(filename: string) {
  return Object.assign(new EventEmitter(), {
    savePath: '',
    cancelled: false,
    getFilename: () => filename,
    getURL: () => `https://example.test/${filename}`,
    setSavePath(p: string) {
      this.savePath = p;
    },
    getSavePath() {
      return this.savePath;
    },
    getReceivedBytes: () => 4,
    getTotalBytes: () => 4,
    cancel() {
      this.cancelled = true;
    },
  });
}

void test('S1-P0-01 / S2-P0-01 / S1-P1-01 / S1-P1-02: 槽位隔离、重建防撞、动态下载绑定、失败不入池与迁槽保名', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-pool-iso-'));
  const prevHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = dir;
  const core = path.join(dir, 'core');
  let store = new Store(core);
  await store.load();
  try {
    const sessionsByPath = new Map<string, Session>();
    const loadedExts: Array<{ dir: string; ses: Session }> = [];
    const makeSes = (label: string) =>
      Object.assign(new EventEmitter(), {
        __label: label,
        getUserAgent: () => 'Mozilla/5.0 Chrome/130.0.0.0',
        setUserAgent() {},
        setPermissionRequestHandler() {},
        setCertificateVerifyProc() {},
        setProxy: async () => {},
        closeAllConnections: async () => {},
        clearCache: async () => {},
        clearAuthCache: async () => {},
        clearStorageData: async () => {},
        clearData: async () => {},
        clearCodeCaches: async () => {},
        clearHostResolverCache: async () => {},
        flushStorageData: () => {},
        loadExtension: async function (this: Session, extDir: string) {
          loadedExts.push({ dir: extDir, ses: this });
        },
        protocol: { handle: () => {}, unhandle: () => {} },
      }) as unknown as Session;

    const sessionFromPath = (storagePath: string): Session => {
      let ses = sessionsByPath.get(storagePath);
      if (!ses) {
        ses = makeSes(path.basename(storagePath));
        sessionsByPath.set(storagePath, ses);
      }
      return ses;
    };

    const factory = new EnvSessionFactory({ store, onChange: () => {}, sessionFromPath });
    const pendings = new Map<string, EnvPending>();

    // 1) 创建 env-a 并准备目录/代理/下载
    const envA = store.create({ id: 'env-a', name: 'A', proxy: 'http://a1:[REDACTED]@127.0.0.1:8801' });
    const cfgA = store.configFor(envA.id)!;
    const prepA = await factory.prepareSession(envA.id, cfgA);
    const slotAPath = cfgA.storagePath;
    const pendingA = new EnvPending();
    pendings.set('env-a', pendingA);
    wireDownloads(
      prepA.session,
      'env-a',
      (eid) => pendings.get(eid),
      () => {},
    );

    // 2) 删除 env-a 入池并清理下载历史；确认 unwire 后触发下载直接取消
    const rmA = await factory.remove('env-a', { purgeData: true });
    assert.deepEqual(rmA, { pooled: true });
    const cancelledItem = createFakeDownloadItem('stale.txt');
    (prepA.session as unknown as EventEmitter).emit('will-download', {}, cancelledItem);
    assert.equal(cancelledItem.cancelled, true);
    clearDownloads('env-a');
    store.remove('env-a');
    pendings.delete('env-a');

    // 3) 创建 env-b 复用 env-a 槽位并写代理、扩展、数据与下载
    const envB = store.create({ id: 'env-b', name: 'B', proxy: 'http://b1:[REDACTED]@127.0.0.1:8802' });
    const prepB = await factory.prepareSession(envB.id, store.configFor(envB.id)!);
    assert.equal(prepB.session, prepA.session);
    const cfgB = store.configFor('env-b')!;
    assert.equal(cfgB.storagePath, slotAPath);
    mkdirSync(path.join(cfgB.storagePath, 'extensions', 'my-ext'), { recursive: true });
    writeFileSync(path.join(cfgB.storagePath, 'extensions', 'my-ext', 'manifest.json'), '{}');
    const pendingB = new EnvPending();
    pendings.set('env-b', pendingB);
    wireDownloads(
      prepB.session,
      'env-b',
      (eid) => pendings.get(eid),
      () => {},
    );
    const dlB = createFakeDownloadItem('b-file.txt');
    (prepB.session as unknown as EventEmitter).emit('will-download', {}, dlB);
    assert.equal(dlB.cancelled, false);
    assert.equal(listDownloads('env-b').length, 1);

    // 4) 重建同名 env-a：必须分配全新无冲突 storagePath 与独立 Session，零串漏
    store.create({ id: 'env-a', name: 'A2', proxy: 'http://a2:[REDACTED]@127.0.0.1:8803' });
    const cfgA2 = store.configFor('env-a')!;
    assert.notEqual(cfgA2.storagePath, cfgB.storagePath);
    const prepA2 = await factory.prepareSession('env-a', cfgA2);
    assert.notEqual(prepA2.session, prepB.session);
    assert.equal(factory.envIdForSession(prepB.session), 'env-b');
    assert.equal(factory.envIdForSession(prepA2.session), 'env-a');
    assert.equal(lookupSessionProxyUrl(prepB.session), 'http://b1:[REDACTED]@127.0.0.1:8802');
    assert.equal(lookupSessionProxyUrl(prepA2.session), 'http://a2:[REDACTED]@127.0.0.1:8803');
    // 再次从 env-b 触发下载仍归属 env-b，绝不串漏到重建的 env-a
    const dlB2 = createFakeDownloadItem('b-file-2.txt');
    (prepB.session as unknown as EventEmitter).emit('will-download', {}, dlB2);
    assert.equal(listDownloads('env-b').length, 2);
    assert.equal(listDownloads('env-a').length, 0);
    unwireDownloads(prepB.session);

    // 5) 非空目录（仅含 Network/Cookies 或 extensions/）严禁判定为空白目录或被池化槽位替换
    const envCDir = path.join(core, 'sessions', 'env-c');
    mkdirSync(path.join(envCDir, 'Network'), { recursive: true });
    writeFileSync(path.join(envCDir, 'Network', 'Cookies'), 'x');
    assert.equal(hasPersistedSessionData(envCDir), true);
    const envDDir = path.join(core, 'sessions', 'env-d');
    mkdirSync(path.join(envDDir, 'extensions', 'e1'), { recursive: true });
    assert.equal(hasPersistedSessionData(envDDir), true);

    // 6) prepareSession 在换槽后必须对实际生效槽位路径加载扩展（而非旧路径）
    await factory.remove('env-a', { purgeData: true });
    store.remove('env-a');
    const envE = store.create({ id: 'env-e', name: 'E' });
    const oldEnvEPath = store.configFor(envE.id)!.storagePath;
    mkdirSync(path.join(cfgA2.storagePath, 'extensions', 'reused-ext'), { recursive: true });
    loadedExts.length = 0;
    await factory.prepareSession('env-e', store.configFor('env-e')!);
    assert.equal(store.configFor('env-e')!.storagePath, cfgA2.storagePath);
    assert.notEqual(store.configFor('env-e')!.storagePath, oldEnvEPath);
    assert.ok(loadedExts.some((item) => item.dir.startsWith(cfgA2.storagePath)));

    // 7) 重启与 WARREN_HOME 跨根搬迁保留复用槽目录名且零碰撞
    store.database
      .prepare('UPDATE environments SET storage_path = ? WHERE id = ?')
      .run('/old/home/sessions/env-a', 'env-b');
    store.database
      .prepare('UPDATE environments SET storage_path = ? WHERE id = ?')
      .run(`/old/home/sessions/${path.basename(cfgA2.storagePath)}`, 'env-e');
    factory.dispose();
    closeDatabases();
    store = new Store(core);
    await store.load();
    assert.equal(store.configFor('env-b')?.storagePath, path.join(core, 'sessions', 'env-a'));
    assert.equal(store.configFor('env-e')?.storagePath, path.join(core, 'sessions', path.basename(cfgA2.storagePath)));

    // 8) resetSessionForPool：任一步抛错均返回 false（绝不入池），且优先使用 Electron 45 ses.extensions.* API
    const modernRemoved: string[] = [];
    const dirtySes = {
      setCertificateVerifyProc() {},
      setPermissionRequestHandler() {},
      setProxy: async () => {
        throw new Error('proxy reset failed');
      },
      clearCache: async () => {},
      clearStorageData: async () => {},
      clearData: async () => {
        throw new Error('clearData failed');
      },
      extensions: {
        getAllExtensions: () => [{ id: 'ext-modern' }],
        removeExtension: (extId: string) => {
          modernRemoved.push(extId);
        },
      },
    } as unknown as Session;
    const cleanOk = await resetSessionForPool({
      id: 'dirty-1',
      ses: dirtySes,
      slotPath: undefined,
      purgeData: true,
      clearStorageData: async () => {},
    });
    assert.equal(cleanOk, false);
    assert.deepEqual(modernRemoved, ['ext-modern']);

    clearDownloads('env-b');
    clearDownloads('env-a');
  } finally {
    closeDatabases();
    process.env.WARREN_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
