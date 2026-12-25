import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildIncompatiblePluginStub,
  evaluatePluginCompatibility,
  satisfiesEngines,
} from '../src/main/plugins/compat.ts';
import {
  cleanupPluginDataSnapshot,
  createPluginDataSnapshot,
  restorePluginDataSnapshot,
  startUpgradeHealthWatch,
} from '../src/main/plugins/installer-snapshot.ts';
import {
  PluginCrashBreaker,
  clearSafeModeFlag,
  evaluateStartupSafety,
  markBootStable,
  writeSafeModeFlag,
} from '../src/main/startup-safety.ts';
import {
  evaluateAutoReplaceEligibility,
  prepareAndLaunchMacAtomicUpdate,
} from '../src/main/updates/app-install-mac.ts';
import {
  readPendingUpdate,
  reconcilePendingUpdateOnBoot,
  writePendingUpdate,
} from '../src/main/updates/boot-receipt.ts';

void test('compat: semver 畸形区间与非字符串 engines.warren 一律 fail-closed', () => {
  assert.equal(satisfiesEngines('>=0.3.0 <1.0.0', '0.3.5'), true);
  assert.equal(satisfiesEngines('>=9.0.0', '0.3.5'), false);
  assert.equal(satisfiesEngines('not-a-valid-range!!!', '0.3.5'), false);
  assert.equal(satisfiesEngines('>=0.1.0', 'invalid-ver'), false);
  assert.equal(satisfiesEngines('^0.3.0', '0.3.5-beta.1'), false);

  const badEngine = evaluatePluginCompatibility(
    {
      name: '@test/bad',
      version: '1.0.0',
      warren: { apiVersion: '4', name: 'Bad', runtime: 'sandbox', engines: { warren: 123 } },
    },
    '0.3.5',
  );
  assert.equal(badEngine.compatible, false);

  const badApi = evaluatePluginCompatibility(
    {
      name: '@test/old',
      version: '1.0.0',
      warren: { apiVersion: '3', name: 'Old', runtime: 'sandbox' },
    },
    '0.3.5',
  );
  assert.equal(badApi.compatible, false);

  const stub = buildIncompatiblePluginStub({
    id: 'com.test.old',
    rawPkg: { name: '@test/old', version: '1.0.0', warren: { apiVersion: '3', name: 'Old', runtime: 'sandbox' } },
    dir: '/tmp/old',
    state: { installs: {}, enabled: {}, granted: {}, revoked: {}, settings: {}, skillExposed: {} } as never,
    reason: badApi.reason ?? 'incompatible',
  });
  assert.equal(stub.status, 'incompatible');
  assert.equal(stub.id, 'com.test.old');
});

void test('startup-safety: 双层崩溃熔断阈值边界与 safe-mode 标志优先级', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-safe-'));
  try {
    // 1 次未就绪启动不触发安全模式，第 2 次触发 boot-crash-loop
    const boot1 = evaluateStartupSafety({ homeDir: tmpDir, argv: [], env: {}, recordAttempt: true });
    assert.equal(boot1.active, false);
    const boot2 = evaluateStartupSafety({ homeDir: tmpDir, argv: [], env: {}, recordAttempt: true });
    assert.equal(boot2.active, false);
    assert.equal(boot2.sentinel.consecutiveUnreadyBoots, 2);
    const boot3 = evaluateStartupSafety({ homeDir: tmpDir, argv: [], env: {}, recordAttempt: false });
    assert.equal(boot3.active, true);
    assert.equal(boot3.reason, 'boot-crash-loop');

    markBootStable(tmpDir);
    assert.equal(evaluateStartupSafety({ homeDir: tmpDir, argv: [], env: {} }).active, false);

    // CLI / env / flag-file 触发
    assert.equal(evaluateStartupSafety({ homeDir: tmpDir, argv: ['--safe-mode'], env: {} }).reason, 'cli');
    assert.equal(evaluateStartupSafety({ homeDir: tmpDir, argv: [], env: { WARREN_SAFE_MODE: '1' } }).reason, 'env');
    writeSafeModeFlag(tmpDir, true, 'manual-diag');
    assert.equal(evaluateStartupSafety({ homeDir: tmpDir, argv: [], env: {} }).reason, 'flag-file');
    clearSafeModeFlag(tmpDir);
    assert.equal(evaluateStartupSafety({ homeDir: tmpDir, argv: [], env: {} }).active, false);

    // PluginCrashBreaker: 存活超窗重置，窗内 2 次熔断
    const breaker = new PluginCrashBreaker({ windowMs: 10_000, threshold: 2 });
    assert.equal(breaker.recordCrash('p1', 1_000, 2_000).trip, false);
    assert.equal(breaker.recordCrash('p1', 2_000, 20_000).count, 1, '存活超窗应重置计数');
    assert.equal(breaker.recordCrash('p1', 20_500, 21_000).trip, true, '观察窗内连续 2 次必须熔断');
    breaker.reset('p1');
    assert.equal(breaker.recordCrash('p1', 22_000, 22_500).trip, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('installer-snapshot: 无 data.db 插件绝不建空库；有 WAL 库在健康观察窗失败时彻底回滚', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-snap-'));
  const snapRoot = path.join(tmpDir, 'snaps');
  try {
    // 1. 空目录无 data.db：绝不凭空创建 data.db
    const emptyDataDir = path.join(tmpDir, 'empty-plugin');
    await mkdir(emptyDataDir, { recursive: true });
    const emptySnap = await createPluginDataSnapshot('p-empty', emptyDataDir, snapRoot);
    assert.equal(emptySnap.hasData, false);
    assert.equal(existsSync(path.join(emptyDataDir, 'data.db')), false);

    // 2. 真实 SQLite WAL 库：快照 → 升级破坏/残留 → 回滚恢复原值
    const dbDir = path.join(tmpDir, 'wal-plugin');
    await mkdir(dbDir, { recursive: true });
    const dbFile = path.join(dbDir, 'data.db');
    const db = new DatabaseSync(dbFile);
    db.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('a', 'v1');",
    );
    db.close();

    const snap = await createPluginDataSnapshot('p-wal', dbDir, snapRoot);
    assert.equal(snap.hasData, true);

    // 模拟新版本污染数据并留下 wal 文件
    const dirtyDb = new DatabaseSync(dbFile);
    dirtyDb.exec("PRAGMA journal_mode = WAL; UPDATE kv SET v = 'corrupted' WHERE k = 'a';");
    dirtyDb.close();

    let rolledBack = false;
    const watch = startUpgradeHealthWatch({
      windowMs: 120,
      pollIntervalMs: 20,
      isHealthy: () => false,
      onHealthy: () => undefined,
      onUnhealthy: async () => {
        await restorePluginDataSnapshot(snap);
        rolledBack = true;
      },
    });
    const outcome = await watch.promise;
    assert.equal(outcome, 'rolled-back');
    assert.equal(rolledBack, true);

    const restoredDb = new DatabaseSync(dbFile);
    const row = restoredDb.prepare("SELECT v FROM kv WHERE k = 'a'").get() as { v: string };
    restoredDb.close();
    assert.equal(row.v, 'v1', '回滚后 SQLite 数据必须严格恢复为升级前 v1');
    await cleanupPluginDataSnapshot(snap);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

async function waitForExit(pid: number, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`detached /bin/sh pid=${pid} 未在 ${timeoutMs}ms 内退出`);
}

void test('app-install-mac + boot-receipt: 特殊字符路径零注入、失败回退与越界备份路径拒删', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-mac-'));
  try {
    // 前置门控：非 macOS、preview、未签名、/Volumes 只读卷、AppTranslocation
    const base = {
      platform: 'darwin' as const,
      isPackaged: true,
      execPath: '/Applications/Warren.app/Contents/MacOS/Warren',
      targetVersion: '0.4.0',
      verifiedTeamId: 'TEAM123',
      requireVerifiedSignature: true,
      checkParentWritable: () => true,
    };
    assert.equal(evaluateAutoReplaceEligibility({ ...base, platform: 'linux' }).canAutoReplaceApp, false);
    assert.equal(evaluateAutoReplaceEligibility({ ...base, channel: 'preview' }).canAutoReplaceApp, false);
    assert.equal(
      evaluateAutoReplaceEligibility({ ...base, execPath: '/Volumes/Warren/Warren.app/Contents/MacOS/Warren' })
        .canAutoReplaceApp,
      false,
    );
    assert.equal(
      evaluateAutoReplaceEligibility({
        ...base,
        execPath: '/private/var/folders/xx/AppTranslocation/ABC/d/Warren.app/Contents/MacOS/Warren',
      }).canAutoReplaceApp,
      false,
    );
    assert.equal(evaluateAutoReplaceEligibility(base).canAutoReplaceApp, true);

    // 含空格、引号、美元符的特殊字符路径：通过环境变量传递，绝不 shell 注入
    const trickyParent = path.join(tmpDir, "Apps' $(echo pwned)");
    const targetApp = path.join(trickyParent, 'Warren.app');
    const homeDir = path.join(tmpDir, 'home');
    await mkdir(path.join(targetApp, 'Contents'), { recursive: true });
    await writeFile(path.join(targetApp, 'Contents', 'Info.plist'), '<plist/>', 'utf8');
    const fakeZip = path.join(tmpDir, 'update.zip');
    await writeFile(fakeZip, 'zip', 'utf8');

    const res = await prepareAndLaunchMacAtomicUpdate({
      homeDir,
      fromVersion: '0.3.5',
      targetVersion: '0.4.0',
      verifiedTeamId: 'TEAM123',
      zipPath: fakeZip,
      execPath: path.join(targetApp, 'Contents', 'MacOS', 'Warren'),
      appBundlePath: targetApp,
      isPackaged: true,
      platform: 'darwin',
      waitMaxSecs: 2,
      skipRelaunch: true,
      oldPid: 99999999,
      checkParentWritable: () => true,
      extractZip: async (_zip, stagingDir) => {
        const stagedApp = path.join(stagingDir, 'Warren.app');
        await mkdir(path.join(stagedApp, 'Contents'), { recursive: true });
        await writeFile(path.join(stagedApp, 'Contents', 'Info.plist'), '<plist>v2</plist>', 'utf8');
      },
      stripQuarantine: async () => undefined,
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      const script = await readFile(res.scriptPath, 'utf8');
      assert.ok(!script.includes('pwned'), '替换脚本内绝不可拼接路径，必须全走环境变量');
      const pending = readPendingUpdate(homeDir);
      assert.equal(pending?.targetVersion, '0.4.0');
      assert.ok(res.pid, '应返回 detached /bin/sh pid');
      await waitForExit(res.pid);
      const installedPlist = await readFile(path.join(targetApp, 'Contents', 'Info.plist'), 'utf8');
      assert.match(installedPlist, /v2/, '原子替换脚本退出后目标 Info.plist 应已升级为 v2');
    }

    // boot-receipt 越界备份路径拒删：构造指向父目录外的 ../evil.app
    const evilHome = path.join(tmpDir, 'evil-home');
    const victimFile = path.join(tmpDir, 'victim-keep.txt');
    await writeFile(victimFile, 'do-not-delete', 'utf8');
    writePendingUpdate(evilHome, {
      fromVersion: '0.3.5',
      targetVersion: '0.4.0',
      targetAppPath: targetApp,
      backupAppPath: path.join(trickyParent, '..', 'victim-keep.txt'),
      createdAt: new Date().toISOString(),
    });
    let rmCalled = false;
    const bootRes = await reconcilePendingUpdateOnBoot({
      homeDir: evilHome,
      currentVersion: '0.4.0',
      rmBackup: async () => {
        rmCalled = true;
      },
    });
    assert.equal(bootRes.receipt?.status, 'updated');
    assert.equal(rmCalled, false, '越界备份路径必须拒绝调用 rmBackup');
    assert.ok(bootRes.cleanupError);
    assert.equal(existsSync(victimFile), true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
