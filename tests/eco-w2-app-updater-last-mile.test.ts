import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createUpdateIpcHandlers } from '../src/main/ipc-update-routes.ts';
import type { AppUpdate } from '../src/main/updates/app-update.ts';
import {
  evaluateAutoReplaceEligibility,
  prepareAndLaunchMacAtomicUpdate,
} from '../src/main/updates/app-install-mac.ts';
import {
  clearBlockedVersion,
  isSafeBackupAppPath,
  pendingUpdatePath,
  readPendingUpdate,
  readUpdateBootState,
  reconcilePendingUpdateOnBoot,
  writePendingUpdate,
} from '../src/main/updates/boot-receipt.ts';
import { findIncompatiblePluginsForTarget } from '../src/main/updates/plugin-compat-check.ts';
import type { AppUpdateStatus } from '../src/shared/types.ts';

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'warren-eco-w2-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function createFakeApp(appDir: string, version: string): void {
  const contents = path.join(appDir, 'Contents');
  const macos = path.join(contents, 'MacOS');
  mkdirSync(macos, { recursive: true });
  writeFileSync(path.join(contents, 'Info.plist'), `<plist><string>${version}</string></plist>\n`, 'utf8');
  writeFileSync(path.join(macos, 'Warren'), '#!/bin/sh\n', { encoding: 'utf8', mode: 0o755 });
}

function waitForExit(pid: number, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        process.kill(pid, 0);
      } catch {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`helper pid ${pid} did not exit within ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

void test('macOS 原子替换脚本：旧 PID 退出后同卷替换成功并保留 .old 备份与 pending-update.json', async () => {
  await withTempDir(async (root) => {
    const homeDir = path.join(root, 'home');
    const appsDir = path.join(root, 'Applications');
    const targetApp = path.join(appsDir, 'Warren.app');
    const zipPath = path.join(root, 'Warren-darwin-arm64-0.5.0.zip');
    createFakeApp(targetApp, '0.4.0');
    writeFileSync(zipPath, 'fake-zip', 'utf8');

    const result = await prepareAndLaunchMacAtomicUpdate({
      homeDir,
      fromVersion: '0.4.0',
      targetVersion: '0.5.0',
      channel: 'stable',
      verifiedTeamId: 'TEAM123456',
      zipPath,
      execPath: path.join(targetApp, 'Contents', 'MacOS', 'Warren'),
      isPackaged: true,
      platform: 'darwin',
      oldPid: 999999,
      waitMaxSecs: 2,
      skipRelaunch: true,
      nowTs: 1700000001000,
      checkParentWritable: () => true,
      extractZip: async (_zip, stagingDir) => {
        createFakeApp(path.join(stagingDir, 'Warren.app'), '0.5.0');
      },
      stripQuarantine: async () => undefined,
      verifyStagedApp: async () => ({ ok: true }),
    });

    assert.equal(result.ok, true);
    assert.ok(result.ok);
    const pending = readPendingUpdate(homeDir);
    assert.ok(pending);
    assert.equal(pending.fromVersion, '0.4.0');
    assert.equal(pending.targetVersion, '0.5.0');
    assert.equal(pending.backupAppPath, result.backupAppPath);

    await waitForExit(result.pid!);

    const installedPlist = readFileSync(path.join(targetApp, 'Contents', 'Info.plist'), 'utf8');
    const backupPlist = readFileSync(path.join(result.backupAppPath, 'Contents', 'Info.plist'), 'utf8');
    assert.match(installedPlist, /0\.5\.0/);
    assert.match(backupPlist, /0\.4\.0/);
    assert.equal(existsSync(result.stagingDir), false);
  });
});

void test('macOS 原子替换脚本：第二步 mv 失败时 100% 自动将 .old 备份移回原位回滚', async () => {
  await withTempDir(async (root) => {
    const homeDir = path.join(root, 'home');
    const appsDir = path.join(root, 'Applications');
    const targetApp = path.join(appsDir, 'Warren.app');
    const zipPath = path.join(root, 'Warren-darwin-arm64-0.5.0.zip');
    const fakeBin = path.join(root, 'fake-bin');
    const counterFile = path.join(root, 'mv-count');
    mkdirSync(fakeBin, { recursive: true });
    createFakeApp(targetApp, '0.4.0');
    writeFileSync(zipPath, 'fake-zip', 'utf8');
    writeFileSync(counterFile, '0', 'utf8');

    // 仅拦截第 2 次 mv（staged -> target）模拟原子替换中断，第 1 次与第 3 次（回滚）走真实 /bin/mv
    const mvShim = path.join(fakeBin, 'mv');
    writeFileSync(
      mvShim,
      [
        '#!/bin/sh',
        `counter_file="${counterFile}"`,
        'count=$(cat "$counter_file")',
        'count=$((count + 1))',
        'printf "%s" "$count" > "$counter_file"',
        'if [ "$count" -eq 2 ]; then',
        '  exit 1',
        'fi',
        'exec /bin/mv "$@"',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(mvShim, 0o755);

    const result = await prepareAndLaunchMacAtomicUpdate({
      homeDir,
      fromVersion: '0.4.0',
      targetVersion: '0.5.0',
      channel: 'stable',
      verifiedTeamId: 'TEAM123456',
      zipPath,
      execPath: path.join(targetApp, 'Contents', 'MacOS', 'Warren'),
      isPackaged: true,
      platform: 'darwin',
      oldPid: 999999,
      waitMaxSecs: 2,
      skipRelaunch: true,
      nowTs: 1700000002000,
      pathEnv: `${fakeBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      checkParentWritable: () => true,
      extractZip: async (_zip, stagingDir) => {
        createFakeApp(path.join(stagingDir, 'Warren.app'), '0.5.0');
      },
      stripQuarantine: async () => undefined,
      verifyStagedApp: async () => ({ ok: true }),
    });

    assert.equal(result.ok, true);
    assert.ok(result.ok);
    await waitForExit(result.pid!);

    const mvCount = Number(readFileSync(counterFile, 'utf8'));
    assert.equal(mvCount, 3, '应触发 backup -> fail -> rollback 三次 mv');
    const restoredPlist = readFileSync(path.join(targetApp, 'Contents', 'Info.plist'), 'utf8');
    assert.match(restoredPlist, /0\.4\.0/, '原 .app 必须被回滚恢复');
    assert.equal(existsSync(result.backupAppPath), false, '回滚后 backup 不应残留');
    assert.equal(existsSync(result.stagingDir), false, '失败后暂存目录应被清理');
  });
});

void test('macOS 原子替换脚本：旧 PID 超时未退出时不触碰原 .app 并清理暂存目录', async () => {
  await withTempDir(async (root) => {
    const homeDir = path.join(root, 'home');
    const appsDir = path.join(root, 'Applications');
    const targetApp = path.join(appsDir, 'Warren.app');
    const zipPath = path.join(root, 'Warren-darwin-arm64-0.5.0.zip');
    createFakeApp(targetApp, '0.4.0');
    writeFileSync(zipPath, 'fake-zip', 'utf8');

    const sleeper = spawn('/bin/sleep', ['10'], { stdio: 'ignore' });
    try {
      const result = await prepareAndLaunchMacAtomicUpdate({
        homeDir,
        fromVersion: '0.4.0',
        targetVersion: '0.5.0',
        channel: 'stable',
        verifiedTeamId: 'TEAM123456',
        zipPath,
        execPath: path.join(targetApp, 'Contents', 'MacOS', 'Warren'),
        isPackaged: true,
        platform: 'darwin',
        oldPid: sleeper.pid!,
        waitMaxSecs: 1,
        skipRelaunch: true,
        nowTs: 1700000003000,
        checkParentWritable: () => true,
        extractZip: async (_zip, stagingDir) => {
          createFakeApp(path.join(stagingDir, 'Warren.app'), '0.5.0');
        },
        stripQuarantine: async () => undefined,
        verifyStagedApp: async () => ({ ok: true }),
      });

      assert.equal(result.ok, true);
      assert.ok(result.ok);
      await waitForExit(result.pid!, 5000);

      assert.match(readFileSync(path.join(targetApp, 'Contents', 'Info.plist'), 'utf8'), /0\.4\.0/);
      assert.equal(existsSync(result.backupAppPath), false);
      assert.equal(existsSync(result.stagingDir), false);
    } finally {
      sleeper.kill('SIGKILL');
    }
  });
});

void test('退化门控：/Volumes、AppTranslocation、-preview、不可写父目录、未验签均返回 false 并附原因', () => {
  const base = {
    platform: 'darwin' as const,
    isPackaged: true,
    targetVersion: '0.5.0',
    channel: 'stable' as const,
    verifiedTeamId: 'TEAM123456',
    checkParentWritable: () => true,
  };

  const volumes = evaluateAutoReplaceEligibility({
    ...base,
    execPath: '/Volumes/Warren DMG/Warren.app/Contents/MacOS/Warren',
  });
  assert.equal(volumes.canAutoReplaceApp, false);
  assert.match(volumes.fallbackReason ?? '', /只读|Volumes/);

  const translocated = evaluateAutoReplaceEligibility({
    ...base,
    execPath: '/private/var/folders/xx/T/AppTranslocation/ABC/d/Warren.app/Contents/MacOS/Warren',
  });
  assert.equal(translocated.canAutoReplaceApp, false);
  assert.match(translocated.fallbackReason ?? '', /AppTranslocation/);

  const preview = evaluateAutoReplaceEligibility({
    ...base,
    targetVersion: '0.5.0-preview.1',
    targetTag: 'v0.5.0-preview.1',
    channel: 'preview',
    execPath: '/Applications/Warren.app/Contents/MacOS/Warren',
  });
  assert.equal(preview.canAutoReplaceApp, false);
  assert.match(preview.fallbackReason ?? '', /预览/);

  const unwritable = evaluateAutoReplaceEligibility({
    ...base,
    execPath: '/Applications/Warren.app/Contents/MacOS/Warren',
    checkParentWritable: () => false,
  });
  assert.equal(unwritable.canAutoReplaceApp, false);
  assert.match(unwritable.fallbackReason ?? '', /写/);

  const unsigned = evaluateAutoReplaceEligibility({
    ...base,
    verifiedTeamId: undefined,
    execPath: '/Applications/Warren.app/Contents/MacOS/Warren',
  });
  assert.equal(unsigned.canAutoReplaceApp, false);
  assert.match(unsigned.fallbackReason ?? '', /签名|Team ID/);

  const linux = evaluateAutoReplaceEligibility({
    ...base,
    platform: 'linux',
    execPath: '/opt/warren/Warren.app/Contents/MacOS/Warren',
  });
  assert.equal(linux.canAutoReplaceApp, false);
});

void test('boot-receipt：版本匹配记录成功并安全清备份；版本不匹配写 blockedVersion 防死循环', async () => {
  await withTempDir(async (root) => {
    const homeDir = path.join(root, 'home');
    const appsDir = path.join(root, 'Applications');
    const targetApp = path.join(appsDir, 'Warren.app');
    const backupApp = path.join(appsDir, '.Warren.app.old-1700000004000');
    const stagingDir = path.join(appsDir, '.warren-update-staging-1700000004000-abcd');
    createFakeApp(targetApp, '0.5.0');
    createFakeApp(backupApp, '0.4.0');
    mkdirSync(stagingDir, { recursive: true });

    // 安全路径校验：拒绝跨域、非 .old 后缀、符号链接（含悬空软链）、软链+`..` 越界与 currentAppBundlePath 不匹配
    assert.equal(isSafeBackupAppPath(backupApp, targetApp, targetApp), true);
    assert.equal(isSafeBackupAppPath(path.join(root, '.Warren.app.old-1'), targetApp), false);
    assert.equal(isSafeBackupAppPath(path.join(appsDir, 'Other.app'), targetApp), false);
    const evilLink = path.join(appsDir, '.Warren.app.old-999');
    symlinkSync(root, evilLink);
    assert.equal(isSafeBackupAppPath(evilLink, targetApp), false);

    // 悬空软链：lstatSync 直接拦截（绝不被 existsSync 跳过）
    const danglingLink = path.join(appsDir, '.Warren.app.old-888');
    symlinkSync(path.join(root, 'does-not-exist'), danglingLink);
    assert.equal(isSafeBackupAppPath(danglingLink, targetApp), false);

    // 软链 + `..` 词法折叠越界攻击：外部 victim 目录必须毫发无损
    const victimDir = path.join(root, 'victim');
    const victimSub = path.join(victimDir, 'sub');
    const victimTarget = path.join(victimDir, '.Warren.app.old-123');
    mkdirSync(victimSub, { recursive: true });
    createFakeApp(victimTarget, '0.1.0');
    const jumpLink = path.join(appsDir, 'link');
    symlinkSync(victimSub, jumpLink);
    const traversalBackup = `${jumpLink}/../.Warren.app.old-123`;
    assert.equal(isSafeBackupAppPath(traversalBackup, targetApp), false);
    writePendingUpdate(homeDir, {
      fromVersion: '0.4.0',
      targetVersion: '0.5.0',
      targetAppPath: targetApp,
      backupAppPath: traversalBackup,
      createdAt: '2026-12-26T00:00:00.000Z',
    });
    let removedPaths: string[] = [];
    const traversalBoot = await reconcilePendingUpdateOnBoot({
      homeDir,
      currentVersion: '0.5.0',
      currentAppBundlePath: targetApp,
      rmBackup: async (p) => {
        removedPaths.push(p);
      },
    });
    assert.equal(traversalBoot.cleanedBackup, false);
    assert.match(traversalBoot.cleanupError ?? '', /拒绝清理/);
    assert.equal(removedPaths.length, 0);
    assert.equal(existsSync(victimTarget), true, '外部 victim 目录必须毫发无损');

    // currentAppBundlePath 不匹配：拒绝清理其他应用的备份
    const otherApp = path.join(appsDir, 'Other.app');
    createFakeApp(otherApp, '0.5.0');
    assert.equal(isSafeBackupAppPath(backupApp, targetApp, otherApp), false);
    writePendingUpdate(homeDir, {
      fromVersion: '0.4.0',
      targetVersion: '0.5.0',
      targetAppPath: targetApp,
      backupAppPath: backupApp,
      createdAt: '2026-12-26T00:00:00.000Z',
    });
    removedPaths = [];
    const mismatchBoot = await reconcilePendingUpdateOnBoot({
      homeDir,
      currentVersion: '0.5.0',
      currentAppBundlePath: otherApp,
      rmBackup: async (p) => {
        removedPaths.push(p);
      },
    });
    assert.equal(mismatchBoot.cleanedBackup, false);
    assert.match(mismatchBoot.cleanupError ?? '', /不匹配/);
    assert.equal(removedPaths.length, 0);
    assert.equal(existsSync(backupApp), true);

    // 1) 版本匹配 + 合法同级备份 + 匹配 currentAppBundlePath → 成功回执 + 清理备份与暂存 + 删除 pending-update.json
    writePendingUpdate(homeDir, {
      fromVersion: '0.4.0',
      targetVersion: '0.5.0',
      targetAppPath: targetApp,
      backupAppPath: backupApp,
      stagingDir,
      createdAt: '2026-12-26T00:00:00.000Z',
    });
    const okBoot = await reconcilePendingUpdateOnBoot({
      homeDir,
      currentVersion: '0.5.0',
      currentAppBundlePath: targetApp,
    });
    assert.equal(okBoot.receipt?.status, 'updated');
    assert.equal(okBoot.receipt?.message, '已成功更新至 v0.5.0');
    assert.equal(okBoot.cleanedBackup, true);
    assert.equal(existsSync(backupApp), false);
    assert.equal(existsSync(stagingDir), false);
    assert.equal(existsSync(pendingUpdatePath(homeDir)), false);

    // 2) 版本不匹配 → 失败回执 + blockedVersion 防死循环 + 手动清除
    writePendingUpdate(homeDir, {
      fromVersion: '0.5.0',
      targetVersion: '0.6.0',
      targetAppPath: targetApp,
      backupAppPath: path.join(appsDir, '.Warren.app.old-1700000005000'),
      createdAt: '2026-12-26T01:00:00.000Z',
    });
    const failBoot = await reconcilePendingUpdateOnBoot({ homeDir, currentVersion: '0.5.0' });
    assert.equal(failBoot.receipt?.status, 'failed');
    assert.equal(failBoot.blockedVersion, '0.6.0');
    assert.equal(readUpdateBootState(homeDir).blockedVersion, '0.6.0');
    assert.equal(existsSync(pendingUpdatePath(homeDir)), false);

    clearBlockedVersion(homeDir);
    assert.equal(readUpdateBootState(homeDir).blockedVersion, undefined);
    assert.equal(readUpdateBootState(homeDir).lastReceipt?.status, 'failed');
  });
});

void test('plugin-compat-check 与 ipc-update-routes：双重预检、阻断盲目重启与手动退化目录打开', async () => {
  await withTempDir(async (root) => {
    const homeDir = path.join(root, 'home');
    const appsDir = path.join(root, 'Applications');
    const targetApp = path.join(appsDir, 'Warren.app');
    const zipPath = path.join(root, 'Warren-darwin-arm64-0.5.0.zip');
    createFakeApp(targetApp, '0.4.0');
    writeFileSync(zipPath, 'fake-zip', 'utf8');

    const pCompat = path.join(root, 'p-compat');
    const pIncompat = path.join(root, 'p-incompat');
    const pDisabled = path.join(root, 'p-disabled');
    mkdirSync(pCompat, { recursive: true });
    mkdirSync(pIncompat, { recursive: true });
    mkdirSync(pDisabled, { recursive: true });
    writeFileSync(
      path.join(pCompat, 'package.json'),
      JSON.stringify({ name: 'p-compat', warren: { engines: { warren: '>=0.4.0' } } }),
    );
    writeFileSync(
      path.join(pIncompat, 'package.json'),
      JSON.stringify({ name: 'p-incompat', warren: { engines: { warren: '<0.5.0' } } }),
    );
    writeFileSync(
      path.join(pDisabled, 'package.json'),
      JSON.stringify({ name: 'p-disabled', warren: { engines: { warren: '<0.5.0' } } }),
    );

    const compatWarnings = await findIncompatiblePluginsForTarget(
      [
        { id: 'compat', name: '兼容插件', version: '1.0.0', enabled: true, dir: pCompat },
        { id: 'incompat', name: '老旧插件', version: '0.9.0', enabled: true, dir: pIncompat },
        { id: 'disabled', name: '停用插件', version: '0.9.0', enabled: false, dir: pDisabled },
      ],
      '0.5.0',
    );
    assert.equal(compatWarnings.length, 1);
    assert.equal(compatWarnings[0]?.id, 'incompat');
    assert.match(compatWarnings[0]?.reason ?? '', /<0\.5\.0/);

    let currentStatus: AppUpdateStatus = {
      currentVersion: '0.4.0',
      channel: 'stable',
      available: true,
      latest: {
        version: '0.5.0',
        tag: 'v0.5.0',
        zipName: 'Warren-darwin-arm64-0.5.0.zip',
        zipUrl: 'https://example.invalid/Warren-darwin-arm64-0.5.0.zip',
        sha256: 'a'.repeat(64),
      },
      downloaded: { path: zipPath, bytes: 8, verifiedTeamId: 'TEAM123456' },
    };

    const fakeUpdater = {
      status: () => currentStatus,
      check: async () => currentStatus,
      download: async () => currentStatus,
      cancelDownload: () => currentStatus,
    } as unknown as AppUpdate;

    let launchCalls = 0;
    let relaunchCalls = 0;
    let revealCalls = 0;
    let canWrite = true;

    const handlers = createUpdateIpcHandlers({
      homeDir,
      getAppUpdate: () => fakeUpdater,
      getCurrentVersion: () => '0.4.0',
      getChannel: () => 'stable',
      isPackaged: () => true,
      execPath: path.join(targetApp, 'Contents', 'MacOS', 'Warren'),
      platform: 'darwin',
      checkParentWritable: () => canWrite,
      listEnvironments: () => [
        { id: 'env-1', status: 'running', editDirtiness: 'edited' },
        { id: 'env-2', status: 'stopped', editDirtiness: 'unknown' },
        { id: 'env-3', status: 'stopped', editDirtiness: 'clean' },
      ],
      hasRunningEnvironments: () => true,
      hasActiveAgentLease: () => true,
      listPlugins: async () => [
        { id: 'compat', name: '兼容插件', version: '1.0.0', enabled: true, dir: pCompat },
        { id: 'incompat', name: '老旧插件', version: '0.9.0', enabled: true, dir: pIncompat },
      ],
      revealItemInFolder: () => {
        revealCalls += 1;
        return true;
      },
      launchAtomicUpdate: async () => {
        launchCalls += 1;
        return {
          ok: true,
          appBundlePath: targetApp,
          stagingDir: path.join(appsDir, '.warren-update-staging-test'),
          stagedAppPath: path.join(appsDir, '.warren-update-staging-test', 'Warren.app'),
          backupAppPath: path.join(appsDir, '.Warren.app.old-1'),
          scriptPath: path.join(appsDir, '.warren-update-staging-test', 'apply-update.sh'),
        };
      },
      prepareForUpdateRelaunch: () => {
        relaunchCalls += 1;
      },
    });

    const preflight = await handlers.prepareInstallUpdate();
    assert.equal(preflight.ready, true);
    assert.equal(preflight.canAutoReplaceApp, true);
    assert.equal(preflight.runningEnvironments, 1);
    assert.equal(preflight.hasActiveAgentLease, true);
    assert.deepEqual(preflight.dirtyEnvironmentIds, ['env-1', 'env-2']);
    assert.equal(preflight.incompatiblePlugins.length, 1);
    assert.equal(preflight.hasRisks, true);

    // 未显式确认 → 拒杀进程重启
    const blocked = await handlers.applyDownloadedUpdate();
    assert.equal(blocked.ok, false);
    assert.equal(blocked.mode, 'blocked');
    assert.equal(launchCalls, 0);
    assert.equal(relaunchCalls, 0);

    // 父目录不可写且已确认 → 退化打开安装包目录
    canWrite = false;
    const fallback = await handlers.applyDownloadedUpdate({ confirmForceClose: true });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.mode, 'manual-fallback');
    assert.equal(revealCalls, 1);
    assert.equal(launchCalls, 0);

    // 父目录可写且已确认 → 启动原子替换并触发退出前释放
    canWrite = true;
    const autoRes = await handlers.applyDownloadedUpdate({ confirmForceClose: true });
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.mode, 'auto-replace');
    assert.equal(launchCalls, 1);
    assert.equal(relaunchCalls, 1);

    // blockedVersion 防重复下载与检查更新自动解除
    writePendingUpdate(homeDir, {
      fromVersion: '0.4.0',
      targetVersion: '0.5.0',
      targetAppPath: targetApp,
      backupAppPath: path.join(appsDir, '.Warren.app.old-2'),
      createdAt: '2026-12-26T02:00:00.000Z',
    });
    await reconcilePendingUpdateOnBoot({ homeDir, currentVersion: '0.4.0' });
    assert.equal(handlers.updateStatus().available, false);
    assert.equal(handlers.updateStatus().blockedVersion, '0.5.0');
    const dlBlocked = await handlers.downloadUpdate();
    assert.match(dlBlocked.error ?? '', /阻止自动重复下载/);
    const afterManualCheck = await handlers.checkUpdate();
    assert.equal(afterManualCheck.blockedVersion, undefined);
    assert.equal(afterManualCheck.available, true);

    // 确认脚本可通过 /bin/sh -n 语法校验，且 mv / rm -rf 全部带 -- 选项终止符
    const scriptCheck = path.join(root, 'syntax.sh');
    const { buildAtomicReplaceScript } = await import('../src/main/updates/app-install-mac.ts');
    const scriptText = buildAtomicReplaceScript();
    assert.match(scriptText, /mv -- "\$WARREN_TARGET_APP" "\$WARREN_BACKUP_APP"/);
    assert.match(scriptText, /rm -rf -- "\$WARREN_STAGING_DIR"/);
    writeFileSync(scriptCheck, scriptText, 'utf8');
    execFileSync('/bin/sh', ['-n', scriptCheck]);
  });
});
