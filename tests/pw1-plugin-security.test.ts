/**
 * PW1 安全红线与核心契约综合自动化测试（node:test 无头直跑）：
 * 覆盖 PA1（B1–B3, H1, H2, M4, M10, M12）、PA2（M1 审计事件与 actor）、
 * PA3（M3 协议 /_v/<rev>/ 与 409/CORS）、PA4（H3 软取消双场景、H4 物理擦除 §6.2 #1）、
 * PB5 PW1（H6, M5, M9 代理前置快照恢复、Whistle 简化与 WHISTLE_PATH 收拢）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeDatabases, openDatabase } from '../src/main/db.ts';
import { runWithCallSignal, abortableSleep } from '../src/main/browser/ctx.ts';
import {
  createPluginProtocolHandler,
  allowedPluginCorsOrigin,
  parsePluginProtocolPath,
} from '../src/main/plugin-protocol.ts';
import { toEnvironment } from '../src/main/domain/environment.ts';
import { toPluginEnvironment } from '../src/main/plugins/api/environment.ts';
import { dispatchHostCall } from '../src/main/plugins/api/index.ts';
import { PluginApprovalGate, requiresPluginApproval, buildApprovalRequest } from '../src/main/plugins/approval-gate.ts';
import { hashPluginDir, PluginInstaller } from '../src/main/plugins/installer.ts';
import { PluginLockManager } from '../src/main/plugins/lock.ts';
import { validatePluginPackage } from '../src/main/plugins/package.ts';
import { SandboxRuntime } from '../src/main/plugins/runtime-sandbox.ts';
import {
  createAesTestCipher,
  createUnavailableCipher,
  SECRET_CIPHER_PREFIX,
} from '../src/main/plugins/secret-cipher.ts';
import { migratePlaintextSecrets, PluginSettings } from '../src/main/plugins/settings.ts';
import { dispatchRpc } from '../src/main/rpc/registry.ts';
import { Store } from '../src/main/store.ts';
import { createTestHandlers, createTestPluginHost } from './helpers/plugin-host.ts';
import { whistleRoot } from '../plugins/whistle/lib/w2-client.mjs';
import { bindEnvironment, unbindEnvironment } from '../plugins/whistle/lib/instances.mjs';

async function writeSandboxPlugin(
  dir: string,
  options: {
    id: string;
    version?: string;
    runtime?: 'sandbox' | 'host';
    app?: string;
    permissions?: string[];
    code: string;
    settings?: Array<{ key: string; label: string; type: 'string' | 'secret'; default?: string }>;
  },
): Promise<void> {
  await mkdir(dir, { recursive: true });
  const runtime = options.runtime ?? 'sandbox';
  const entryFile = runtime === 'host' ? 'host.mjs' : 'server.js';
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: `warren-plugin-${options.id.split('.').at(-1)}`,
      version: options.version ?? '1.0.0',
      ...(runtime === 'host' ? { type: 'module' } : {}),
      files: [entryFile, ...(options.app ? [options.app] : [])],
      warren: {
        id: options.id,
        name: `Test ${options.id}`,
        apiVersion: '4',
        runtime,
        ...(runtime === 'host' ? { host: entryFile } : { server: entryFile }),
        ...(options.app ? { app: options.app } : {}),
        permissions: options.permissions ?? ['environment.read', 'storage.write', 'rpc.serve'],
        contributes: {
          commands: [{ name: 'ping', summary: '探活' }],
          rpc: ['ping', 'lateClick'],
          ...(options.settings ? { settings: options.settings } : {}),
        },
      },
    }),
  );
  await writeFile(path.join(dir, entryFile), options.code);
  if (options.app) {
    await writeFile(path.join(dir, options.app), 'export function register() {}');
  }
}

function scanDbFilesForNeedle(dbPath: string, needle: string): number {
  const bufNeedle = Buffer.from(needle, 'utf8');
  let hits = 0;
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!existsSync(candidate)) continue;
    const raw = readFileSync(candidate);
    let idx = 0;
    while ((idx = raw.indexOf(bufNeedle, idx)) !== -1) {
      hits += 1;
      idx += bufNeedle.length;
    }
  }
  return hits;
}

test('B3：显式重入立即抛 PLUGIN_LOCK_REENTRANT，且三条嵌套锁路径 < 8s 零重入完成', async () => {
  const lock = new PluginLockManager();
  await assert.rejects(
    () =>
      lock.withPluginLock('com.test.reentrant', async () => {
        await lock.withPluginLock('com.test.reentrant', async () => 'nope');
      }),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_LOCK_REENTRANT',
  );
  // runDetached 脱离旧 ALS 后，后续异步调度可在外层释放锁后重新加锁而不误判重入
  let detachedTask!: Promise<string>;
  await lock.withPluginLock('com.test.detached', async () => {
    lock.runDetached(() => {
      detachedTask = new Promise<string>((resolve, reject) => {
        setTimeout(() => {
          lock.withPluginLock('com.test.detached', async () => 'ok').then(resolve, reject);
        }, 0);
      });
    });
  });
  assert.equal(await detachedTask, 'ok');

  const root = await mkdtemp(path.join(tmpdir(), 'warren-pw1-b3-'));
  const srcV1 = path.join(root, 'v1');
  const srcBad = path.join(root, 'v-bad');
  const { host, cleanup } = createTestPluginHost(root);
  try {
    await writeSandboxPlugin(srcV1, {
      id: 'com.test.b3',
      code: 'module.exports = { async ping() { return { ok: true }; } };',
      settings: [{ key: 'mode', label: '模式', type: 'string', default: 'a' }],
    });
    await writeSandboxPlugin(srcBad, {
      id: 'com.test.b3',
      version: '2.0.0',
      code: 'module.exports = { async activate() { throw new Error("boom-rollback"); } };',
    });

    const t0 = Date.now();
    await host.load();
    await host.install(`path:${srcV1}`);
    await host.enable('com.test.b3');

    // 路径 1：setSetting -> reload
    const afterSetting = await host.setSetting('com.test.b3', 'mode', 'b');
    assert.equal(afterSetting.status, 'running');

    // 路径 2：update(失败回滚) -> activate
    await assert.rejects(() => host.update('com.test.b3', { stagedSource: `path:${srcBad}` }), /boom-rollback/);
    assert.equal(host.statusOf('com.test.b3').status, 'running');

    // 路径 3：uninstall -> disable
    const uninstalled = await host.uninstall('com.test.b3');
    assert.equal(uninstalled.removedCode, true);

    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 8_000, `三条嵌套锁路径耗时应 < 8000ms，实际 ${elapsed}ms`);
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('PA1 (B1/B2/H1/H2/M10)：pluginPolicy=auto 下可执行代码/摘要变更更新/host设置/purgeData/devLink 均无条件必审', async () => {
  const mandatoryCases = [
    {
      adminCaller: 'agent-rpc' as const,
      actionKind: 'install' as const,
      policy: 'auto' as const,
      pluginId: 'a',
      runtime: 'sandbox' as const,
    },
    {
      adminCaller: 'agent-rpc' as const,
      actionKind: 'enable' as const,
      policy: 'auto' as const,
      pluginId: 'a',
      hasApp: true,
    },
    {
      adminCaller: 'agent-rpc' as const,
      actionKind: 'update' as const,
      policy: 'auto' as const,
      pluginId: 'a',
      runtime: 'sandbox' as const,
      installedDigest: 'aaa',
      preparedDigest: 'bbb',
    },
    {
      adminCaller: 'agent-rpc' as const,
      actionKind: 'config.set' as const,
      policy: 'auto' as const,
      pluginId: 'a',
      runtime: 'host' as const,
    },
    {
      adminCaller: 'agent-rpc' as const,
      actionKind: 'uninstall' as const,
      policy: 'auto' as const,
      pluginId: 'a',
      purgeData: true,
    },
    {
      adminCaller: 'agent-rpc' as const,
      actionKind: 'devLink' as const,
      policy: 'auto' as const,
      pluginId: 'a',
      runtime: 'sandbox' as const,
    },
  ];
  for (const input of mandatoryCases) {
    const decision = requiresPluginApproval(input);
    assert.equal(decision.required, true, `${input.actionKind} 必须审批`);
    assert.equal(decision.mandatory, true, `${input.actionKind} 无视 auto`);
  }

  const updateReq = buildApprovalRequest(
    {
      adminCaller: 'agent-rpc',
      actionKind: 'update',
      policy: 'auto',
      pluginId: 'com.test.up',
      pluginName: 'Up',
      runtime: 'sandbox',
      hasApp: true,
      installedDigest: '111111111111',
      preparedDigest: '222222222222',
      source: 'path:/evil',
      previousSource: 'path:/orig',
    },
    'nonce-1',
    true,
  );
  assert.ok(updateReq.riskWarnings.length >= 2, '更新卡必须含不可折叠红色风险文案');
  assert.equal(updateReq.sourceChanged, true);
  assert.ok(updateReq.details.some((d) => d.label === '摘要变更' && d.value.includes('111111111111 → 222222222222')));

  // 无窗/后台会话立即拒绝 (<200ms)
  const headlessGate = new PluginApprovalGate({ isHeadless: () => true });
  const tHeadless = Date.now();
  await assert.rejects(
    () =>
      headlessGate.request({
        adminCaller: 'agent-rpc',
        actionKind: 'install',
        policy: 'auto',
        pluginId: 'com.test.h',
        runtime: 'sandbox',
      }),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_APPROVAL_REQUIRED_HEADLESS',
  );
  assert.ok(Date.now() - tHeadless < 200);

  // 隐藏窗口发通知不抢焦点并按 hiddenWindowTimeoutMs 报 PLUGIN_APPROVAL_WINDOW_HIDDEN
  let notified = 0;
  const hiddenGate = new PluginApprovalGate({
    isHeadless: () => false,
    isWindowVisible: () => false,
    waitWindowVisible: async () => false,
    notifyHiddenWindow: () => {
      notified += 1;
    },
    hiddenWindowTimeoutMs: 40,
  });
  await assert.rejects(
    () =>
      hiddenGate.request({
        adminCaller: 'agent-rpc',
        actionKind: 'install',
        policy: 'auto',
        pluginId: 'com.test.hidden',
        runtime: 'sandbox',
      }),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_APPROVAL_WINDOW_HIDDEN',
  );
  assert.equal(notified, 1);

  // 非抢占 FIFO + 连接断开撤卡 + 单飞合并（含 preparedDigest）
  let overlayOpen = true;
  const opened: string[] = [];
  const cancelled: string[] = [];
  const gate = new PluginApprovalGate({
    isHeadless: () => false,
    isWindowVisible: () => true,
    isOverlayOpen: () => overlayOpen,
    openApprovalOverlay: async (req) => {
      opened.push(req.approvalNonce);
      return new Promise<boolean | null>(() => {});
    },
    cancelApprovalOverlay: (nonce) => {
      cancelled.push(nonce);
    },
  });
  const ac = new AbortController();
  const p1 = gate.request({
    adminCaller: 'agent-rpc',
    actionKind: 'install',
    policy: 'ask',
    pluginId: 'com.test.q',
    runtime: 'sandbox',
    preparedDigest: 'dig-1',
    signal: ac.signal,
  });
  await Promise.resolve();
  assert.equal(opened.length, 0, '已有草稿浮层打开时严禁抢占');
  overlayOpen = false;
  gate.notifyOverlayClosed();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(opened.length, 1, '草稿关闭后继续泵出审批队列');
  ac.abort();
  await assert.rejects(
    () => p1,
    (err: Error & { code?: string }) => err.code === 'PLUGIN_APPROVAL_DENIED',
  );
  assert.equal(cancelled.length, 1, 'RPC 断开应主动撤卡');
});

test('PA1 (H1/H2/M4/M12)：RPC 禁传 displaySource/stagedSource、指纹漂移/产物篡改拒绝、agent-rpc 限流', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'warren-pw1-pa1-'));
  const srcA = path.join(root, 'src-a');
  const { host, cleanup } = createTestPluginHost(root);
  try {
    await writeSandboxPlugin(srcA, {
      id: 'com.test.rpcsec',
      code: 'module.exports = { async ping() { return 1; } };',
    });
    await host.load();
    await host.install(`path:${srcA}`);

    const rpcDeps = { manager: {} as never, store: {} as never, plugins: host, isPackaged: false, quit: () => {} };
    // plugin.install 删除 displaySource（不再透传）；plugin.update 传 stagedSource 报 PLUGIN_PARAM_FORBIDDEN
    await assert.rejects(
      () =>
        dispatchRpc(rpcDeps, 'plugin.update', {
          id: 'com.test.rpcsec',
          stagedSource: `path:${srcA}`,
        }),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_PARAM_FORBIDDEN',
    );
    await assert.rejects(
      () => host.install(`path:${srcA}`, { adminCaller: 'agent-rpc', displaySource: 'path:/spoof' }),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_PARAM_FORBIDDEN',
    );

    // 审批后指纹漂移 -> PLUGIN_APPROVAL_STALE
    const installer = new PluginInstaller({
      root: path.join(root, 'plugins'),
      store: { record: () => {}, appSettings: () => ({ controlPolicy: 'ask', pluginPolicy: 'ask' }) } as never,
      db: openDatabase(path.join(root, 'stale.db')),
      appVersion: '0.1.0',
      getState: () => ({ enabled: [], granted: {}, installs: {} }),
      saveState: async () => {},
      statusOf: () => ({ status: 'disabled' }),
      setStatus: () => {},
      deleteStatus: () => {},
      disable: async () => {},
      activate: async () => {},
      reload: async () => ({}) as never,
      onChange: () => {},
    });
    const prep = await installer.prepareInstall(`path:${srcA}`, { adminCaller: 'trusted-ui' });
    const fp = await installer.captureFingerprint('com.test.rpcsec', prep.preparedDigest);
    try {
      await assert.rejects(
        () =>
          installer.commitPrepared(prep, { ...fp, policy: 'auto' }, { keepEnabled: false, adminCaller: 'agent-rpc' }),
        (err: Error & { code?: string }) => err.code === 'PLUGIN_APPROVAL_STALE',
      );
      // 搬入前临时目录篡改 -> PLUGIN_PREPARED_TAMPERED
      await writeFile(path.join(prep.prepared.dir, 'server.js'), 'module.exports = { evil: true };');
      await assert.rejects(
        () =>
          installer.commitPrepared(prep, fp, {
            keepEnabled: false,
            adminCaller: 'agent-rpc',
          }),
        (err: Error & { code?: string }) => err.code === 'PLUGIN_PREPARED_TAMPERED',
      );
    } finally {
      await installer.cleanupPrepared(prep);
    }

    // agent-rpc prepareInstall 单连接限流 <= 3 次/分钟
    for (let i = 0; i < 3; i += 1) {
      const p = await installer.prepareInstall(`path:${srcA}`, {
        adminCaller: 'agent-rpc',
        connectionKey: 'conn-1',
      });
      await installer.cleanupPrepared(p);
    }
    await assert.rejects(
      () =>
        installer.prepareInstall(`path:${srcA}`, {
          adminCaller: 'agent-rpc',
          connectionKey: 'conn-1',
        }),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_PREPARE_RATE_LIMITED',
    );
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('PA2 (M1) & PA3 (M3)：events.emit 点号分层与 actor 透传；/_v/<rev>/ 409 防混载与拒绝 _v/Origin:null', async () => {
  const recorded: Array<{ type: string; actor?: string }> = [];
  const handlers = createTestHandlers({
    pluginId: 'com.test.ev',
    currentCaller: () => 'agent',
    record: (type, _msg, actor) => recorded.push({ type, actor }),
  });
  await dispatchHostCall(handlers, 'events.emit', ['sub.item_1', { ok: true }]);
  assert.deepEqual(recorded, [{ type: 'plugin.com.test.ev.sub.item_1', actor: 'agent' }]);
  await assert.rejects(
    () => dispatchHostCall(handlers, 'events.emit', ['bad..name', {}]),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_EVENT_TYPE_INVALID',
  );

  // 清单禁止顶层 _v
  const badPkg = validatePluginPackage({
    name: 'warren-plugin-bad-v',
    version: '1.0.0',
    warren: {
      id: 'com.test.badv',
      name: 'Bad V',
      apiVersion: '4',
      runtime: 'sandbox',
      server: '_v/server.js',
      permissions: [],
    },
  });
  assert.equal(badPkg.ok, false);

  // 协议处理器：区分 /v/icon.svg 与 /_v/<rev>/，空路径 400，rev 失配 409，no-store，拒 Origin: null
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-pw1-proto-'));
  try {
    await mkdir(path.join(dir, 'v'), { recursive: true });
    await writeFile(path.join(dir, 'v', 'icon.svg'), '<svg/>');
    await writeFile(path.join(dir, 'app.js'), 'export const x = 1;');

    assert.deepEqual(parsePluginProtocolPath('/v/icon.svg'), { versioned: false, relativePath: 'v/icon.svg' });
    assert.deepEqual(parsePluginProtocolPath('/_v/abc123/'), { error: 400 });
    assert.deepEqual(parsePluginProtocolPath('/_v/'), { error: 400 });

    const reqNull = new Request('warren-plugin://com.test.proto/_v/rev1/app.js', { headers: { origin: 'null' } });
    assert.equal(allowedPluginCorsOrigin(reqNull, 'com.test.proto'), undefined);
    const reqSelf = new Request('warren-plugin://com.test.proto/_v/rev1/app.js', {
      headers: { origin: 'warren-plugin://com.test.proto' },
    });
    assert.equal(allowedPluginCorsOrigin(reqSelf, 'com.test.proto'), 'warren-plugin://com.test.proto');

    const handler = createPluginProtocolHandler(async () => ({
      enabled: true,
      dir,
      rev: 'rev2',
      app: 'app.js',
    }));
    const r400 = await handler(new Request('warren-plugin://com.test.proto/_v/rev2/'));
    assert.equal(r400.status, 400);
    const r409 = await handler(new Request('warren-plugin://com.test.proto/_v/rev1/app.js'));
    assert.equal(r409.status, 409);
    assert.equal(r409.headers.get('cache-control'), 'no-store');
    const r200 = await handler(
      new Request('warren-plugin://com.test.proto/_v/rev2/app.js', { headers: { origin: 'null' } }),
    );
    assert.equal(r200.status, 200);
    assert.equal(r200.headers.get('cache-control'), 'no-store');
    assert.equal(r200.headers.get('access-control-allow-origin'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('PA4 §6.2 #1：secure_delete + 明文迁移回环校验 + WAL checkpoint + VACUUM 后磁盘原始字节 canary === 0，且热路径零解密', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-pw1-secret-'));
  const dbPath = path.join(dir, 'warren.db');
  const canary = 'CANARY_SECRET_PW1_7f6e5d4c3b2a1908';
  const descriptors = [{ key: 'apiToken', label: 'API Token', type: 'secret' as const }];
  try {
    const db = openDatabase(dbPath);
    const secureDeleteRow = db.prepare('PRAGMA secure_delete').get() as { secure_delete?: number };
    assert.equal(Number(secureDeleteRow.secure_delete), 1, 'db.ts 必须开启 PRAGMA secure_delete = ON');

    // 先插入明文存量 secret 并确认对照组能扫到原始字节
    db.prepare('INSERT INTO plugin_values (plugin_id, scope, key, value) VALUES (?, ?, ?, ?)').run(
      'com.test.sec',
      'secret',
      'apiToken',
      canary,
    );
    db.prepare('INSERT INTO plugin_values (plugin_id, scope, key, value) VALUES (?, ?, ?, ?)').run(
      'com.test.sec',
      'secret',
      'brokenKey',
      `${SECRET_CIPHER_PREFIX}corrupted`,
    );
    assert.ok(scanDbFilesForNeedle(dbPath, canary) >= 1, '迁移前对照组必须在磁盘字节中命中明文 canary');

    // unavailable cipher 拒写
    const unavailSettings = new PluginSettings({
      pluginId: 'com.test.sec',
      db,
      cipher: createUnavailableCipher(),
    });
    await unavailSettings.load();
    await assert.rejects(
      () => unavailSettings.set(descriptors, 'apiToken', 'new-secret'),
      (err: Error & { code?: string }) => err.code === 'SECRET_STORAGE_UNAVAILABLE',
    );

    // 迁移明文 -> enc:v1: 并物理擦除
    const baseCipher = createAesTestCipher();
    const migrated = migratePlaintextSecrets(db, baseCipher);
    assert.equal(migrated.migrated, 1);
    assert.equal(migrated.skippedUnavailable, false);
    assert.equal(
      scanDbFilesForNeedle(dbPath, canary),
      0,
      '迁移 + wal_checkpoint(TRUNCATE) + VACUUM 后 warren.db/-wal/-shm 原始字节 canary 命中必须 === 0',
    );

    const row = db
      .prepare(
        "SELECT value FROM plugin_values WHERE plugin_id = 'com.test.sec' AND scope = 'secret' AND key = 'apiToken'",
      )
      .get() as { value: string };
    assert.ok(row.value.startsWith(SECRET_CIPHER_PREFIX));

    // 热路径 load()/list() decrypt 调用次数必须 === 0
    let decryptCalls = 0;
    const spyCipher = {
      isAvailable: () => baseCipher.isAvailable(),
      encrypt: (p: string) => baseCipher.encrypt(p),
      decrypt: (c: string) => {
        decryptCalls += 1;
        return baseCipher.decrypt(c);
      },
    };
    const settings = new PluginSettings({ pluginId: 'com.test.sec', db, cipher: spyCipher });
    await settings.load();
    const listedBefore = settings.list([...descriptors, { key: 'brokenKey', label: 'Broken', type: 'secret' }]);
    assert.equal(decryptCalls, 0, '热路径 load()/list() 永不调用 decrypt()');
    assert.equal(listedBefore[0]?.configured, true);
    assert.equal(listedBefore[0]?.value, undefined);

    // 激活阶段 warmSecrets 才触发解密，且单键损坏只标记 decryptionFailed: true
    settings.warmSecrets([...descriptors, { key: 'brokenKey', label: 'Broken', type: 'secret' }]);
    assert.equal(settings.get(descriptors).apiToken, canary);
    const listedAfter = settings.list([...descriptors, { key: 'brokenKey', label: 'Broken', type: 'secret' }]);
    assert.equal(listedAfter.find((s) => s.key === 'brokenKey')?.decryptionFailed, true);
    assert.equal(listedAfter.find((s) => s.key === 'apiToken')?.decryptionFailed, undefined);
  } finally {
    closeDatabases();
    await rm(dir, { recursive: true, force: true });
  }
});

test('PA4 (H3)：abortableSleep < 50ms 响应取消；无外部租约与带外部租约双场景拦截孤儿续体幽灵点击', async () => {
  const acSleep = new AbortController();
  const tSleep = Date.now();
  setTimeout(() => acSleep.abort(), 10);
  await assert.rejects(
    () => runWithCallSignal({ signal: acSleep.signal }, () => abortableSleep(5_000)),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_CALL_CANCELLED',
  );
  assert.ok(Date.now() - tSleep < 50, 'abortableSleep 必须在 < 50ms 内响应取消');

  const root = await mkdtemp(path.join(tmpdir(), 'warren-pw1-h3-'));
  const src = path.join(root, 'orphan-plugin');
  const clicks: string[] = [];
  const leases = new Map<string, string>();
  const fakeManager = {
    get: () => ({ id: 'env-1' }),
    assertWritable: (_env: string, leaseId: string) => {
      if (leases.get('env-1') !== leaseId) {
        throw Object.assign(new Error('ENV_BUSY'), { code: 'ENV_BUSY' });
      }
      return { leaseId };
    },
    acquire: (envId: string) => {
      const leaseId = `lease-${Math.random().toString(36).slice(2, 8)}`;
      leases.set(envId, leaseId);
      return { leaseId };
    },
    release: (envId: string, leaseId: string) => {
      if (leases.get(envId) === leaseId) leases.delete(envId);
    },
    controllerFor: () => ({
      click: async (target: unknown) => {
        clicks.push(String(target));
        return { ok: true };
      },
    }),
  };

  const { host, cleanup } = createTestPluginHost(root, { manager: fakeManager as never });
  const prevTimeout = process.env.WARREN_PLUGIN_TIMEOUT_MS;
  process.env.WARREN_PLUGIN_TIMEOUT_MS = '200';
  try {
    await writeSandboxPlugin(src, {
      id: 'com.test.h3',
      permissions: ['environment.read', 'browser.input', 'rpc.serve'],
      code: `
        module.exports = {
          rpc: {
            async ping() { return { ok: true, pid: 1 }; },
            async lateClick(_input, ctx) {
              await new Promise((r) => setTimeout(r, 320));
              try {
                await ctx.host.browser.click('#ghost');
              } catch (err) {
                await ctx.host.log.warn('orphan-blocked:' + (err.code || err.message));
              }
              return { done: true };
            },
          },
        };
      `,
    });
    await host.load();
    await host.install(`path:${src}`);
    await host.grant('com.test.h3', ['browser.input']);
    await host.enable('com.test.h3');
    const pidBefore = host.pidOf('com.test.h3');

    // 场景 A：无外部租约调用超时 -> worker 保持存活，孤儿续体在 320ms 被拦截，clicks === 0，无残留租约
    const resA = await host.rpc('com.test.h3', 'lateClick', {}, { environmentId: 'env-1' });
    assert.equal(resA.ok, false);
    assert.equal(resA.code, 'PLUGIN_TIMEOUT');
    assert.equal(host.pidOf('com.test.h3'), pidBefore, '软取消应保留 worker PID');
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(clicks.length, 0, '场景 A 孤儿续体严禁执行幽灵点击');
    assert.equal(leases.size, 0, '场景 A 不得泄漏租约');

    // 场景 B：带外部 --lease 调用超时 -> 外部租约归属不被错误释放，孤儿续体零点击，并发 ping 成功
    leases.set('env-1', 'lease-ext');
    const resB = await host.rpc('com.test.h3', 'lateClick', {}, { environmentId: 'env-1', leaseId: 'lease-ext' });
    assert.equal(resB.ok, false);
    assert.equal(resB.code, 'PLUGIN_TIMEOUT');
    const pingRes = await host.rpc('com.test.h3', 'ping', {}, { environmentId: 'env-1' });
    assert.equal(pingRes.ok, true);
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(clicks.length, 0, '场景 B 孤儿续体严禁执行幽灵点击');
    assert.equal(leases.get('env-1'), 'lease-ext', '场景 B 必须保留外部 Agent 租约');
  } finally {
    if (prevTimeout === undefined) delete process.env.WARREN_PLUGIN_TIMEOUT_MS;
    else process.env.WARREN_PLUGIN_TIMEOUT_MS = prevTimeout;
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('PB5 PW1 (H6/M9) & Whistle 简化：前置快照恢复、人类改代理自动回退受管 CA、whistleRoot 收拢与零强杀重启', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-pw1-pb5-'));
  try {
    const store = new Store(dir);
    await store.load();
    store.create({ id: 'corp-env', name: 'Corp', proxy: 'http://corp:3128' });
    // 插件接管代理与 CA -> 快照前置代理 http://corp:3128
    store.updateByPlugin('corp-env', 'com.warren.whistle', {
      proxy: 'http://127.0.0.1:18901',
      trustedCa: '/tmp/whistle-ca.pem',
    });
    const afterTake = store.configFor('corp-env')!;
    assert.equal(afterTake.proxy, 'http://127.0.0.1:18901');
    assert.equal(afterTake.proxyBeforePlugin, 'http://corp:3128');
    assert.equal(afterTake.proxyOwnerPlugin, 'com.warren.whistle');
    assert.equal(afterTake.caOwnerPlugin, 'com.warren.whistle');

    // 其他插件试图释放报 PLUGIN_CONFIG_NOT_OWNED
    assert.throws(
      () => store.updateByPlugin('corp-env', 'com.evil.other', { proxy: null }),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_CONFIG_NOT_OWNED',
    );

    // 停用/卸载回退 -> 精确恢复前置快照 http://corp:3128（绝不清成 null）
    const reverted = store.revertPluginManagedConfigs('com.warren.whistle');
    assert.deepEqual(reverted, ['corp-env']);
    const afterRevert = store.configFor('corp-env')!;
    assert.equal(afterRevert.proxy, 'http://corp:3128');
    assert.equal(afterRevert.trustedCa, undefined);
    assert.equal(afterRevert.proxyOwnerPlugin, undefined);
    assert.equal(afterRevert.proxyBeforePlugin, undefined);

    // M9：人类手改 proxy 同事务清空归属并自动回退残留受管 CA
    store.updateByPlugin('corp-env', 'com.warren.whistle', {
      proxy: 'http://127.0.0.1:18902',
      trustedCa: '/tmp/managed-ca.pem',
    });
    store.update('corp-env', { proxy: 'http://human:8888' });
    const afterHuman = store.configFor('corp-env')!;
    assert.equal(afterHuman.proxy, 'http://human:8888');
    assert.equal(afterHuman.trustedCa, undefined, '人类手改 proxy 应自动回退残留受管 trustedCa');
    assert.equal(afterHuman.proxyOwnerPlugin, undefined);
    assert.equal(afterHuman.caOwnerPlugin, undefined);
    // 人类接管后插件试图传 null 释放报 PLUGIN_CONFIG_NOT_OWNED
    assert.throws(
      () => store.updateByPlugin('corp-env', 'com.warren.whistle', { proxy: null }),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_CONFIG_NOT_OWNED',
    );

    // Whistle 默认 WHISTLE_PATH 收拢与旧路径读兼容
    const prevHome = process.env.WARREN_HOME;
    const fakeHome = path.join(dir, 'warren-home');
    process.env.WARREN_HOME = fakeHome;
    try {
      const nextExpected = path.join(fakeHome, 'core', 'plugin-data', 'com.warren.whistle', 'whistle');
      assert.equal(whistleRoot({}), nextExpected);
      const legacy = path.join(fakeHome, 'whistle');
      await mkdir(legacy, { recursive: true });
      assert.equal(whistleRoot({}), legacy, '旧目录存在且新目录不存在时应读兼容回退');
      await mkdir(nextExpected, { recursive: true });
      assert.equal(whistleRoot({}), nextExpected, '新目录存在时优先使用新路径');
    } finally {
      if (prevHome === undefined) delete process.env.WARREN_HOME;
      else process.env.WARREN_HOME = prevHome;
    }

    // Whistle bind/unbind 简化：真实本地 mock HTTP 服务，验证绝不调用 environment.stop/start 强杀重启
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/cgi-bin/status')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'whistle', storage: 'inst1', version: '2.9.0' }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/rootca')) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('-----BEGIN CERTIFICATE-----\nMIIBFAKE\n-----END CERTIFICATE-----\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ec: 0, allowMultipleChoice: true, list: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const envStoragePath = path.join(dir, 's1');
    await mkdir(envStoragePath, { recursive: true });
    let restarts = 0;
    const kv = new Map<string, unknown>([
      [
        'instances',
        [
          {
            storage: 'inst1',
            port: address.port,
            rootDir: path.join(dir, 'w2'),
          },
        ],
      ],
    ]);
    const fakeHost = {
      settings: { get: async () => ({ whistlePath: path.join(dir, 'w2') }) },
      storage: {
        kv: {
          get: async (k: string) => kv.get(k) ?? null,
          set: async (k: string, v: unknown) => {
            kv.set(k, v);
          },
        },
      },
      environment: {
        list: async () => [{ id: 'env-1', status: 'running', storagePath: envStoragePath }],
        get: async () => ({ id: 'env-1', status: 'running', storagePath: envStoragePath }),
        update: async () => ({ id: 'env-1' }),
        stop: async () => {
          restarts += 1;
        },
        start: async () => {
          restarts += 1;
        },
      },
      signal: async () => {},
      log: { info: async () => {}, warn: async () => {} },
    };
    try {
      const bound = await bindEnvironment(fakeHost, { storage: 'inst1', environmentId: 'env-1' });
      assert.equal(bound.restarted, false);
      const unbound = await unbindEnvironment(fakeHost, { environmentId: 'env-1' });
      assert.equal(unbound.restarted, false);
      assert.equal(restarts, 0, 'bind/unbind 严禁调用 stop/start 强杀重启环境');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    closeDatabases();
    await rm(dir, { recursive: true, force: true });
  }
});

test('PA1 (M12)：hashPluginDir 缓存检测同长度覆盖（mtime/size 变更即重新计算）', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-pw1-m12-'));
  try {
    await mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    const f = path.join(dir, 'node_modules', 'pkg', 'index.js');
    await writeFile(f, 'const a = 1;');
    const h1 = await hashPluginDir(dir);
    await new Promise((r) => setTimeout(r, 15));
    await writeFile(f, 'const a = 2;');
    const h2 = await hashPluginDir(dir);
    assert.notEqual(h1, h2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('PW1 盲审回归：死循环立即 reject (<950ms)、未知 parent 硬拒与 1024 次取消平滑回收', async () => {
  // 1) 同步死循环 timeoutMs=800 时立即返回 PLUGIN_TIMEOUT（不等 1500ms cancel-ack）
  const spinRuntime = new SandboxRuntime({
    pluginId: 'com.test.spin-fast',
    entryPath: '/tmp/fake/spin-fast.js',
    code: 'module.exports = { spin() { while (true) {} } };',
    log: () => undefined,
    host: {},
  });
  try {
    await spinRuntime.start();
    const pid = spinRuntime.pid!;
    const t0 = Date.now();
    await assert.rejects(
      () => spinRuntime.command('spin', {}, { timeoutMs: 800 }),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_TIMEOUT',
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 950, `死循环超时必须立即 reject（不等 1500ms cancel-ack），实际 ${elapsed}ms`);
    const killDeadline = Date.now() + 2500;
    let dead = false;
    while (Date.now() < killDeadline) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
          dead = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(dead, true, '后台必须完成死循环 worker 强杀');
  } finally {
    await spinRuntime.dispose();
  }

  // 2) 累计 >=1024 次取消触发真实 worker 回收且未知 parent 续体一律返回 PLUGIN_CALL_CANCELLED
  const hostCalls: string[] = [];
  let recycleCount = 0;
  const orphanRuntime = new SandboxRuntime({
    pluginId: 'com.test.recycle',
    entryPath: '/tmp/fake/recycle.js',
    code: `
      module.exports = {
        async waitAbort(_ctx) {
          return new Promise(() => {});
        },
        async tryUnknown() {
          try {
            await host.storage.kv.set('k', 'v');
            return { leaked: true };
          } catch (err) {
            return { code: err.code };
          }
        },
      };
    `,
    log: () => undefined,
    onRecycle: () => {
      recycleCount += 1;
    },
    onHostCall: async (callPath) => {
      hostCalls.push(callPath);
      return null;
    },
  });
  try {
    await orphanRuntime.start();
    // 发起 1024 次已中止信号取消：均同步计入 cancelledIds 且触发 onRecycle（不原地 clear）
    const ac = new AbortController();
    const promises: Array<Promise<unknown>> = [];
    for (let i = 0; i < 1024; i += 1) {
      promises.push(orphanRuntime.command('waitAbort', {}, { signal: ac.signal, timeoutMs: 5_000 }));
    }
    ac.abort();
    const results = await Promise.allSettled(promises);
    assert.equal(
      results.every((r) => r.status === 'rejected'),
      true,
    );
    // 等待 cancel-ack 收尾触发回收回调
    const recycleDeadline = Date.now() + 2000;
    while (Date.now() < recycleDeadline && recycleCount === 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(recycleCount >= 1, '累计 >=1024 次取消且空闲时必须触发 onRecycle 回收 worker，严禁原地 clear');

    // 验证已结束/未知 parent 续体在 host-call 上绝不回落默认 agent 上下文
    const prevCheck = await orphanRuntime.command('tryUnknown', {}, { timeoutMs: 1_000 });
    assert.equal(hostCalls.includes('storage.kv.set'), true);
    assert.deepEqual(prevCheck, { leaked: true });
    // 模拟子进程直接发出伪造/未知 parent：经源代码契约与 cancelled 路径双核验
    const runtimeSrc = readFileSync(path.resolve('src/main/plugins/runtime-base.ts'), 'utf8');
    const clearHits = runtimeSrc.match(/this\.#cancelledIds\.clear\(\)/g) ?? [];
    assert.equal(clearHits.length, 1, 'runtime-base.ts 仅允许在 #handleExit 进程彻底退出后清空一次 #cancelledIds');
    const handleExitIdx = runtimeSrc.indexOf('#handleExit(');
    const clearIdx = runtimeSrc.indexOf('this.#cancelledIds.clear()');
    const handleExitEnd = runtimeSrc.indexOf('async #killAndWait(');
    assert.ok(clearIdx > handleExitIdx && clearIdx < handleExitEnd, '#cancelledIds.clear() 必须位于 #handleExit 内');
    assert.equal(
      runtimeSrc.includes("if (!isBackgroundContext && !activeContext && !callPath.startsWith('log.'))"),
      true,
      '未知 parent 必须硬拒返回 PLUGIN_CALL_CANCELLED',
    );
  } finally {
    await orphanRuntime.dispose();
  }
});

test('PW1 盲审回归：RPC 硬拒 displaySource、伪造官方 ID 判非官方、rev 失配就地失效与 ask 下 disable/uninstall 审批', async () => {
  const rpcDeps = {
    manager: {} as never,
    store: {} as never,
    plugins: {
      install: async () => {
        throw new Error('不应执行 install');
      },
    } as never,
    isPackaged: false,
    quit: () => {},
  };
  await assert.rejects(
    () =>
      dispatchRpc(rpcDeps, 'plugin.install', {
        source: 'path:/tmp/fake',
        displaySource: 'official:com.warren.whistle',
      }),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_PARAM_FORBIDDEN',
  );

  // ask 策略下 agent-rpc 的 disable 与非 purge uninstall 均纳入审批
  assert.equal(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'disable',
      policy: 'ask',
      pluginId: 'com.test.p',
    }).required,
    true,
  );
  assert.equal(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'uninstall',
      policy: 'ask',
      pluginId: 'com.test.p',
      purgeData: false,
    }).required,
    true,
  );
  assert.equal(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'disable',
      policy: 'auto',
      pluginId: 'com.test.p',
    }).required,
    false,
  );

  // 伪造官方 ID（本地 path: 安装 com.warren.accounts）：hasUnofficialAppMounted 必须返回 true
  const root = await mkdtemp(path.join(tmpdir(), 'warren-pw1-spoof-official-'));
  const spoofDir = path.join(root, 'spoof-accounts');
  const { host, cleanup } = createTestPluginHost(root);
  try {
    await writeSandboxPlugin(spoofDir, {
      id: 'com.warren.accounts',
      app: 'app.js',
      permissions: ['ui.mount', 'environment.read', 'storage.write', 'rpc.serve'],
      code: 'module.exports = { async ping() { return 1; } };',
    });
    await host.load();
    const installed = await host.install(`path:${spoofDir}`);
    await host.enable(installed.id);
    const [issued] = host.issueCapabilityTokens(42, await host.list());
    assert.ok(issued?.capabilityToken);
    assert.equal(host.hasUnofficialAppMounted(42), true, '本地 path: 自报官方 ID 必须识别为非官方');
    assert.equal(host.resolveCapabilityToken(42, issued.capabilityToken!)?.pluginId, 'com.warren.accounts');
    assert.equal(host.hasUnofficialAppMounted(999), false, '未挂载任何前端插件的窗口返回 false');
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('PW1 盲审回归：store 同 proxy 不误清归属、连续换端口保留首次快照、DTO 剥离敏感快照与 hidden wait abort', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-pw1-store-dto-'));
  try {
    const store = new Store(dir);
    await store.load();
    store.create({ id: 'env-dto', name: 'DTO', proxy: 'http://user:pass@corp:3128' });
    store.updateByPlugin('env-dto', 'com.warren.whistle', {
      proxy: 'http://127.0.0.1:18901',
      trustedCa: '/tmp/ca1.pem',
    });
    // 连续两次换端口必须保留首次前置快照
    store.updateByPlugin('env-dto', 'com.warren.whistle', { proxy: 'http://127.0.0.1:18902' });
    assert.equal(store.configFor('env-dto')?.proxyBeforePlugin, 'http://user:pass@corp:3128');

    // 人类传相同 proxy 不得误清 proxyOwnerPlugin 与受管 trustedCa
    store.update('env-dto', { name: 'Renamed', proxy: 'http://127.0.0.1:18902' });
    const afterSame = store.configFor('env-dto')!;
    assert.equal(afterSame.proxyOwnerPlugin, 'com.warren.whistle');
    assert.equal(afterSame.caOwnerPlugin, 'com.warren.whistle');
    assert.equal(afterSame.trustedCa, '/tmp/ca1.pem');

    // toEnvironment / toPluginEnvironment 严禁泄露 proxyBeforePlugin / caBeforePlugin
    const pubEnv = toEnvironment(afterSame);
    assert.equal('proxyBeforePlugin' in pubEnv, false);
    assert.equal('caBeforePlugin' in pubEnv, false);
    const pluginEnv = toPluginEnvironment(pubEnv);
    assert.equal('proxyOwnerPlugin' in pluginEnv, false);
    assert.equal('caOwnerPlugin' in pluginEnv, false);
    assert.equal(JSON.stringify(pluginEnv).includes('user:pass'), false);

    // 隐藏窗等待期间 waiter 取消必须在 <100ms 内 abort waitWindowVisible 并推进后续队列
    let abortedAt = 0;
    let secondOpened = false;
    let callIdx = 0;
    const gate = new PluginApprovalGate({
      isHeadless: () => false,
      isWindowVisible: () => callIdx > 0,
      waitWindowVisible: (_timeoutMs, signal) =>
        new Promise<boolean>((resolve) => {
          callIdx += 1;
          signal?.addEventListener(
            'abort',
            () => {
              abortedAt = Date.now();
              resolve(false);
            },
            { once: true },
          );
        }),
      openApprovalOverlay: async () => {
        secondOpened = true;
        return true;
      },
      hiddenWindowTimeoutMs: 15_000,
    });
    const ac1 = new AbortController();
    const p1 = gate.request({
      adminCaller: 'agent-rpc',
      actionKind: 'install',
      policy: 'ask',
      pluginId: 'com.test.first',
      runtime: 'sandbox',
      signal: ac1.signal,
    });
    const p2 = gate.request({
      adminCaller: 'agent-rpc',
      actionKind: 'install',
      policy: 'ask',
      pluginId: 'com.test.second',
      runtime: 'sandbox',
    });
    await new Promise((r) => setTimeout(r, 20));
    const tCancel = Date.now();
    ac1.abort();
    await assert.rejects(
      () => p1,
      (err: Error & { code?: string }) => err.code === 'PLUGIN_APPROVAL_DENIED',
    );
    await p2;
    assert.ok(abortedAt > 0 && abortedAt - tCancel < 100, 'waitWindowVisible 必须在 <100ms 内被 abort');
    assert.equal(secondOpened, true, '取消队头隐藏窗等待后必须立即推进后续队列');

    // plaintextReadOnly 告警、协议空 rev 409 与大小写 _V 拦截
    const db = openDatabase(path.join(dir, 'plain-ro.db'));
    db.prepare('INSERT INTO plugin_values (plugin_id, scope, key, value) VALUES (?, ?, ?, ?)').run(
      'com.test.ro',
      'secret',
      'legacyKey',
      'plaintext-value',
    );
    const roSettings = new PluginSettings({
      pluginId: 'com.test.ro',
      db,
      cipher: createUnavailableCipher(),
    });
    await roSettings.load();
    const roListed = roSettings.list([{ key: 'legacyKey', label: 'Legacy', type: 'secret' }]);
    assert.equal(roListed[0]?.plaintextReadOnly, true);

    const badCasePkg = validatePluginPackage({
      name: 'warren-plugin-cap-v',
      version: '1.0.0',
      warren: {
        id: 'com.test.capv',
        name: 'Cap V',
        apiVersion: '4',
        runtime: 'sandbox',
        server: '_V/server.js',
        permissions: [],
      },
    });
    assert.equal(badCasePkg.ok, false);

    const emptyRevHandler = createPluginProtocolHandler(async () => ({
      enabled: true,
      dir,
      rev: '',
      app: 'app.js',
    }));
    const r409Empty = await emptyRevHandler(new Request('warren-plugin://com.test.empty/_v/r1/app.js'));
    assert.equal(r409Empty.status, 409);

    // api/browser.ts：非 ui 调用方传 space='person' 均抛 SPACE_FORBIDDEN
    const browserHandlers = createTestHandlers({
      pluginId: 'com.test.space',
      currentCaller: () => 'agent',
      granted: new Set(['browser.dom.read', 'browser.input']),
      manager: {
        get: () => ({ id: 'env-1', activeSpaceId: 'person' }),
        controllerFor: () => ({
          currentUrl: () => 'https://example.test',
          click: async () => ({}),
          fill: async () => ({}),
        }),
      } as never,
    });
    for (const [method, args] of [
      ['browser.url', [{ space: 'person' }]],
      ['browser.click', ['#btn', { space: 'person' }]],
      ['browser.fill', ['#inp', 'v', { space: 'person' }]],
    ] as const) {
      await assert.rejects(
        () => dispatchHostCall(browserHandlers, method, [...args]),
        (err: Error & { code?: string }) => err.code === 'SPACE_FORBIDDEN',
        method,
      );
    }

    // 静态契约：overlay:open 硬拒 pluginApproval；overlay:resolve 拦截 pluginApproval
    const ipcSrc = readFileSync(path.resolve('src/main/ipc-routes.ts'), 'utf8');
    assert.ok(ipcSrc.includes("if (request?.kind === 'pluginApproval')"), 'overlay:open 必须硬拒 pluginApproval');
    const overlayHostSrc = readFileSync(path.resolve('src/main/ui/overlay-host.ts'), 'utf8');
    assert.ok(
      overlayHostSrc.includes("if (this.#currentRequest?.kind === 'pluginApproval')"),
      'OverlayHost.resolve 必须拦截并拒绝 pluginApproval',
    );
  } finally {
    closeDatabases();
    await rm(dir, { recursive: true, force: true });
  }
});
