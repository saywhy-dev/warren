import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppUpdate } from '../src/main/updates/app-update.ts';
import { findIncompatiblePluginsForTarget } from '../src/main/updates/plugin-compat-check.ts';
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
      verifyStagedApp: async () => ({ ok: true }),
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

async function listPartFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const names = await readdir(dir);
  return names.filter((name) => name.includes('.part-'));
}

void test('AppUpdate: 跨平台模拟 darwin 验签门禁与默认 Node HTTP 下载全分支', async () => {
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const origExpectedTeamId = process.env.WARREN_EXPECTED_TEAM_ID;
  delete process.env.WARREN_EXPECTED_TEAM_ID;
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-upd-xplat-'));
  const updatesDir = path.join(tmpDir, 'updates');
  const payload = Buffer.from('synthetic-warren-darwin-arm64-zip-payload-v040', 'utf8');
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  const wrongSha = '0'.repeat(64);
  const zipName = 'Warren-darwin-arm64-0.4.0.zip';

  let activeZipRoute = '/redir.zip';
  let activeSha = payloadSha;
  const openSlowResponses = new Set<http.ServerResponse>();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    if (reqUrl.pathname === '/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v0.4.0',
          assets: [
            { name: 'SHA256SUMS.txt', browser_download_url: `${baseUrl}/SHA256SUMS.txt` },
            { name: zipName, browser_download_url: `${baseUrl}${activeZipRoute}` },
          ],
        }),
      );
      return;
    }
    if (reqUrl.pathname === '/SHA256SUMS.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${activeSha}  ${zipName}\n`);
      return;
    }
    if (reqUrl.pathname === '/redir.zip') {
      res.writeHead(302, { location: '/payload.zip' });
      res.end();
      return;
    }
    if (reqUrl.pathname === '/loop.zip') {
      res.writeHead(302, { location: '/loop.zip' });
      res.end();
      return;
    }
    if (reqUrl.pathname === '/payload.zip') {
      res.writeHead(200, { 'content-length': String(payload.byteLength) });
      res.end(payload);
      return;
    }
    if (reqUrl.pathname === '/error500.zip') {
      res.writeHead(500);
      res.end('boom');
      return;
    }
    if (reqUrl.pathname === '/badlen.zip') {
      res.writeHead(200, { 'content-length': String(payload.byteLength + 16), connection: 'close' });
      res.write(payload, () => {
        res.socket?.destroy();
      });
      return;
    }
    if (reqUrl.pathname === '/slow.zip') {
      openSlowResponses.add(res);
      res.on('close', () => openSlowResponses.delete(res));
      res.writeHead(200, { 'content-length': '2048' });
      res.write(Buffer.from('partial-chunk-16'));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const releaseApiUrl = `http://127.0.0.1:${port}/releases/latest`;

  try {
    // 1. resolveRunningTeamId 返回空与 'not set' -> fail-closed 报错并清理 .part-*
    for (const badTeamId of [undefined, '   ', 'not set']) {
      const updater = new AppUpdate({
        currentVersion: '0.3.0',
        updatesDir,
        channel: 'stable',
        isPackaged: true,
        releaseApiUrl,
        resolveRunningTeamId: async () => badTeamId,
      });
      await updater.check();
      const res = await updater.download();
      assert.match(res.error ?? '', /缺少预期 Apple Team ID/);
      assert.deepEqual(await listPartFiles(updatesDir), []);
      assert.equal(existsSync(path.join(updatesDir, zipName)), false);
    }

    // 2. verifySignature 返回 { ok: false, reason } -> fail-closed 拒绝并清理 .part-*
    {
      const updater = new AppUpdate({
        currentVersion: '0.3.0',
        updatesDir,
        channel: 'stable',
        isPackaged: true,
        releaseApiUrl,
        resolveRunningTeamId: async () => 'TEAMOK1234',
        verifySignature: async () => ({ ok: false, reason: 'synthetic invalid seal' }),
      });
      await updater.check();
      const res = await updater.download();
      assert.match(res.error ?? '', /安装包签名校验未通过：synthetic invalid seal/);
      assert.deepEqual(await listPartFiles(updatesDir), []);
      assert.equal(existsSync(path.join(updatesDir, zipName)), false);
    }

    // 3. verifySignature 返回不匹配的 teamId -> fail-closed 拒绝并清理 .part-*
    {
      const updater = new AppUpdate({
        currentVersion: '0.3.0',
        updatesDir,
        channel: 'stable',
        isPackaged: true,
        releaseApiUrl,
        resolveRunningTeamId: async () => 'TEAMOK1234',
        verifySignature: async () => ({ ok: true, teamId: 'WRONGTEAM9' }),
      });
      await updater.check();
      const res = await updater.download();
      assert.match(res.error ?? '', /Team ID 不符：期望 TEAMOK1234，实际 WRONGTEAM9/);
      assert.deepEqual(await listPartFiles(updatesDir), []);
      assert.equal(existsSync(path.join(updatesDir, zipName)), false);
    }

    // 4. 默认 Node HTTP 302 重定向跟随 + 签名匹配 -> 成功落盘
    {
      const updater = new AppUpdate({
        currentVersion: '0.3.0',
        updatesDir,
        channel: 'stable',
        isPackaged: true,
        releaseApiUrl,
        resolveRunningTeamId: async () => 'TEAMOK1234',
        verifySignature: async () => ({ ok: true, teamId: 'TEAMOK1234' }),
      });
      await updater.check();
      const res = await updater.download();
      assert.equal(res.error, undefined);
      assert.equal(res.downloaded?.verifiedTeamId, 'TEAMOK1234');
      assert.equal(existsSync(path.join(updatesDir, zipName)), true);
      assert.deepEqual(await listPartFiles(updatesDir), []);
    }

    // 5. 默认 Node HTTP 重定向超限 / HTTP 500 / Content-Length 不一致 / SHA256 不一致
    activeZipRoute = '/loop.zip';
    {
      const updater = new AppUpdate({ currentVersion: '0.3.0', updatesDir, releaseApiUrl });
      await updater.check();
      assert.match((await updater.download()).error ?? '', /下载重定向次数过多/);
      assert.deepEqual(await listPartFiles(updatesDir), []);
    }

    activeZipRoute = '/error500.zip';
    {
      const updater = new AppUpdate({ currentVersion: '0.3.0', updatesDir, releaseApiUrl });
      await updater.check();
      assert.match((await updater.download()).error ?? '', /下载失败：HTTP 500/);
      assert.deepEqual(await listPartFiles(updatesDir), []);
    }

    activeZipRoute = '/badlen.zip';
    {
      const updater = new AppUpdate({ currentVersion: '0.3.0', updatesDir, releaseApiUrl });
      await updater.check();
      assert.ok((await updater.download()).error, 'truncated Node HTTP response must fail');
      assert.deepEqual(await listPartFiles(updatesDir), []);
    }

    // 显式验证 #verifyDownloadedArtifact 的 Content-Length 不一致检测（流正常结束但字节数不符）
    {
      const mismatchFetch: typeof fetch = async (url) => {
        const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (u.endsWith('/releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.4.0',
              assets: [
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://mock.test/SHA256SUMS.txt' },
                { name: zipName, browser_download_url: 'https://mock.test/mismatch.zip' },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.endsWith('/SHA256SUMS.txt')) {
          return new Response(`${payloadSha}  ${zipName}\n`, { status: 200 });
        }
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength + 16) },
        });
      };
      const updater = new AppUpdate({
        currentVersion: '0.3.0',
        updatesDir,
        releaseApiUrl: 'https://mock.test/releases/latest',
        fetch: mismatchFetch,
      });
      await updater.check();
      assert.match((await updater.download()).error ?? '', /下载字节数与 Content-Length 不一致/);
      assert.deepEqual(await listPartFiles(updatesDir), []);
    }

    activeZipRoute = '/payload.zip';
    activeSha = wrongSha;
    {
      const updater = new AppUpdate({ currentVersion: '0.3.0', updatesDir, releaseApiUrl });
      await updater.check();
      assert.match((await updater.download()).error ?? '', /SHA256 与发布页不一致/);
      assert.deepEqual(await listPartFiles(updatesDir), []);
    }

    // 6. 默认 Node HTTP cancelDownload() 中止正在进行的传输并清理 .part-*
    activeZipRoute = '/slow.zip';
    activeSha = payloadSha;
    {
      let cancelled = false;
      const updater = new AppUpdate({
        currentVersion: '0.3.0',
        updatesDir,
        releaseApiUrl,
        onProgress: (st) => {
          if (!cancelled && st.downloading && (st.progressBytes ?? 0) > 0) {
            cancelled = true;
            updater.cancelDownload();
          }
        },
      });
      await updater.check();
      const res = await updater.download();
      assert.equal(cancelled, true);
      assert.equal(res.cancelled, true);
      assert.equal(res.downloading, false);
      assert.deepEqual(await listPartFiles(updatesDir), []);
    }
  } finally {
    for (const res of openSlowResponses) res.destroy();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (originalPlatformDescriptor) {
      Object.defineProperty(process, 'platform', originalPlatformDescriptor);
    }
    if (origExpectedTeamId !== undefined) process.env.WARREN_EXPECTED_TEAM_ID = origExpectedTeamId;
    else delete process.env.WARREN_EXPECTED_TEAM_ID;
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('plugin-compat-check + boot-receipt + app-install-mac: 跨平台异常边界覆盖', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-upd-edge-'));
  try {
    // 1. plugin-compat-check: 不可读 / 非对象 / 非字符串 engines.warren / 范围不兼容
    const missingDir = path.join(tmpDir, 'missing-plugin');
    const warnings = await findIncompatiblePluginsForTarget(
      [
        { id: 'com.test.disabled', enabled: false, dir: missingDir },
        { id: 'com.test.unreadable', enabled: true, dir: missingDir },
        { id: 'com.test.badpkg', enabled: true, dir: tmpDir, rawPkg: 'not-an-object' },
        { id: 'com.test.badengine', enabled: true, dir: tmpDir, rawPkg: { warren: { engines: { warren: 42 } } } },
        { id: 'com.test.noengine', enabled: true, dir: tmpDir, rawPkg: { warren: {} } },
        {
          id: 'com.test.oldrange',
          enabled: true,
          dir: tmpDir,
          rawPkg: { warren: { engines: { warren: '<0.4.0' } } },
        },
      ],
      '0.4.0',
    );
    assert.deepEqual(
      warnings.map((w) => w.id),
      ['com.test.unreadable', 'com.test.badpkg', 'com.test.badengine', 'com.test.oldrange'],
    );
    assert.deepEqual(await findIncompatiblePluginsForTarget([], '   '), []);

    // 2. boot-receipt: 损坏 pending-update.json、stagingDir 越界拒删、符号链接与 currentAppBundlePath 失配
    const homeDir = path.join(tmpDir, 'home');
    await mkdir(homeDir, { recursive: true });
    await writeFile(path.join(homeDir, 'pending-update.json'), '{not-json', 'utf8');
    await reconcilePendingUpdateOnBoot({ homeDir, currentVersion: '0.4.0' });
    assert.equal(existsSync(path.join(homeDir, 'pending-update.json')), false);

    await writeFile(path.join(homeDir, 'pending-update.json'), JSON.stringify({ fromVersion: '0.3.5' }), 'utf8');
    await reconcilePendingUpdateOnBoot({ homeDir, currentVersion: '0.4.0' });
    assert.equal(existsSync(path.join(homeDir, 'pending-update.json')), false);

    const appDir = path.join(tmpDir, 'Apps');
    const targetApp = path.join(appDir, 'Warren.app');
    const otherApp = path.join(appDir, 'Other.app');
    const backupLink = path.join(appDir, '.Warren.app.old-1');
    const badStaging = path.join(appDir, 'evil-staging');
    await mkdir(targetApp, { recursive: true });
    await mkdir(otherApp, { recursive: true });
    await mkdir(badStaging, { recursive: true });
    symlinkSync(otherApp, backupLink);
    writePendingUpdate(homeDir, {
      fromVersion: '0.3.5',
      targetVersion: '0.4.0',
      targetAppPath: targetApp,
      backupAppPath: backupLink,
      stagingDir: badStaging,
      createdAt: new Date().toISOString(),
    });
    const symlinkRes = await reconcilePendingUpdateOnBoot({
      homeDir,
      currentVersion: '0.4.0',
      currentAppBundlePath: otherApp,
    });
    assert.match(symlinkRes.cleanupError ?? '', /不匹配|符号链接/);
    assert.match(symlinkRes.cleanupError ?? '', /暂存目录/);

    // 3. app-install-mac: 缺 zip、缺 .app、缺 Info.plist 与 extractZip 抛错回滚
    const baseOpts = {
      homeDir,
      fromVersion: '0.3.5',
      targetVersion: '0.4.0',
      verifiedTeamId: 'TEAM123',
      execPath: path.join(targetApp, 'Contents', 'MacOS', 'Warren'),
      appBundlePath: targetApp,
      isPackaged: true,
      platform: 'darwin' as const,
      checkParentWritable: () => true,
      stripQuarantine: async () => undefined,
    };
    const missingZip = await prepareAndLaunchMacAtomicUpdate({
      ...baseOpts,
      zipPath: path.join(tmpDir, 'nope.zip'),
    });
    assert.equal(missingZip.ok, false);

    const fakeZip = path.join(tmpDir, 'ok.zip');
    await writeFile(fakeZip, 'zip', 'utf8');
    const noApp = await prepareAndLaunchMacAtomicUpdate({
      ...baseOpts,
      zipPath: fakeZip,
      extractZip: async () => undefined,
    });
    assert.equal(noApp.ok, false);

    const noPlist = await prepareAndLaunchMacAtomicUpdate({
      ...baseOpts,
      zipPath: fakeZip,
      extractZip: async (_zip, staging) => {
        await mkdir(path.join(staging, 'Warren.app'), { recursive: true });
      },
    });
    assert.equal(noPlist.ok, false);

    const thrown = await prepareAndLaunchMacAtomicUpdate({
      ...baseOpts,
      zipPath: fakeZip,
      extractZip: async () => {
        throw new Error('extract boom');
      },
    });
    assert.equal(thrown.ok, false);
    assert.match(thrown.ok ? '' : thrown.fallbackReason, /extract boom/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
