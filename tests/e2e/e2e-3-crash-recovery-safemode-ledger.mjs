/**
 * E2E-3：硬崩溃 SIGKILL 恢复脏 envd.sock / SQLite + WAL 零明文 secret 金丝雀 /
 *        proxy_before_plugin + ca_before_plugin 插件接管代理回滚账本 /
 *        --safe-mode 启动跳过插件激活且不改 plugins.enabled /
 *        boot-sentinel.json 连续 >=2 次未就绪自动触发安全模式并可恢复。
 *
 * 预算：75s（首行注册内层看门狗，Chromium 吞 SIGALRM）。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import {
  CLI_ENTRY,
  REPO_ROOT,
  assertSuiteIsolatedHome,
  emitE2eReport,
  installInnerWatchdog,
  isProcessAlive,
  readJsonSafe,
  registerTrackedPid,
  resolveElectronBinary,
  runCli,
  terminateProcessGroup,
  waitFor,
} from './e2e-harness.mjs';
import { closeDatabases } from '../../src/main/db.ts';
import { PluginHost } from '../../src/main/plugins/host.ts';
import { evaluateStartupSafety, markBootStable, readBootSentinel } from '../../src/main/startup-safety.ts';
import { Store } from '../../src/main/store.ts';

assertSuiteIsolatedHome();
const clearWatchdog = installInnerWatchdog('e2e-3-crash-recovery-safemode-ledger', 75_000, app);
app.on('window-all-closed', () => {});

function createAesCipher() {
  const key = randomBytes(32);
  return {
    isAvailable: () => true,
    encrypt: (plain) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `enc:v1:${Buffer.concat([iv, tag, enc]).toString('base64')}`;
    },
    decrypt: (cipherText) => {
      const raw = Buffer.from(cipherText.slice('enc:v1:'.length), 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

/** @param {string} dbDir @param {string} canary */
function countCanaryInSqlite(dbDir, canary) {
  let hits = 0;
  for (const name of ['warren.db', 'warren.db-wal', 'warren.db-shm']) {
    const file = path.join(dbDir, name);
    if (!existsSync(file)) continue;
    const raw = readFileSync(file);
    if (raw.includes(Buffer.from(canary, 'utf8'))) hits += 1;
  }
  return hits;
}

/**
 * 启动一个真实常驻 Warren 应用实例（运行 `.vite/build/main.cjs`）。
 * @param {string} electronBin
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} extraArgs
 * @param {number[]} spawnedPids
 */
async function startWarrenInstance(electronBin, env, extraArgs, spawnedPids) {
  const child = spawn(electronBin, [REPO_ROOT, '--use-mock-keychain', ...extraArgs], {
    cwd: REPO_ROOT,
    detached: process.platform !== 'win32',
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (child.pid) {
    spawnedPids.push(child.pid);
    registerTrackedPid(child.pid);
  }
  let stderrTail = '';
  child.stderr?.on('data', (chunk) => {
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-2048);
  });
  const warrenHome = String(env.WARREN_HOME);
  const sockPath = path.join(warrenHome, 'runtime', 'envd.sock');
  const runtimePath = path.join(warrenHome, 'runtime', 'runtime.json');
  const ready = await waitFor(
    () => {
      if (child.exitCode !== null || child.signalCode !== null) return 'exited';
      if (!existsSync(sockPath) || !existsSync(runtimePath)) return false;
      const rt = readJsonSafe(runtimePath);
      return rt?.pid === child.pid ? true : false;
    },
    (state) => state === true || state === 'exited',
    25_000,
    100,
  );
  if (ready !== true) {
    throw new Error(
      `Warren 实例未在 25s 内就绪（exitCode=${String(child.exitCode)}, pid=${String(child.pid)}）: ${stderrTail}`,
    );
  }
  return { child, sockPath, runtimePath };
}

async function run() {
  let assertions = 0;
  const check = {
    equal(a, b, msg) {
      assertions += 1;
      assert.equal(a, b, msg);
    },
    notEqual(a, b, msg) {
      assertions += 1;
      assert.notEqual(a, b, msg);
    },
    ok(v, msg) {
      assertions += 1;
      assert.ok(v, msg);
    },
  };

  const startedAt = Date.now();
  // macOS Unix socket sun_path 硬限 104 字节，使用短临时目录确保 runtime/envd.sock 路径 < 60 字节
  const shortTmpRoot = process.platform === 'darwin' && os.tmpdir().length > 20 ? '/tmp' : os.tmpdir();
  const baseTmp = mkdtempSync(path.join(shortTmpRoot, 'we3-'));
  const subWarrenHome = path.join(baseTmp, 'wh');
  const subHome = path.join(baseTmp, 'h');
  const subXdg = path.join(baseTmp, 'x');
  const subTmp = path.join(baseTmp, 't');
  const pluginDir = path.join(baseTmp, 'po');
  for (const d of [subWarrenHome, subHome, subXdg, subTmp, pluginDir]) mkdirSync(d, { recursive: true });

  /** @type {NodeJS.ProcessEnv} */
  const subEnv = {
    ...process.env,
    WARREN_HOME: subWarrenHome,
    HOME: subHome,
    XDG_CONFIG_HOME: subXdg,
    TMPDIR: subTmp,
    WARREN_BACKGROUND: '1',
    WARREN_RESTORE: '0',
  };

  /** @type {number[]} */
  const spawnedPids = [];
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let activeChild;
  /** @type {PluginHost | undefined} */
  let plugins;
  let exitCode = 0;

  try {
    const electronBin = resolveElectronBinary();
    // 运行时动态生成金丝雀，严禁在源码中硬编码秘密字面量
    const secretCanary = `canary-${randomBytes(16).toString('hex')}`;
    const origProxy = 'http://127.0.0.1:41001';
    const origCa = path.join(baseTmp, 'orig-ca.pem');
    const pluginProxy = 'http://127.0.0.1:42002';
    const pluginCa = path.join(baseTmp, 'whistle-ca.pem');
    writeFileSync(origCa, 'ORIG-CA-PLACEHOLDER\n', 'utf8');
    writeFileSync(pluginCa, 'PLUGIN-CA-PLACEHOLDER\n', 'utf8');

    // ① 预置插件与加密 secret 金丝雀 + proxy_before_plugin 账本
    const coreDir = path.join(subWarrenHome, 'core');
    mkdirSync(coreDir, { recursive: true });
    writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'warren-plugin-e2e3-proxy',
        version: '0.1.0',
        type: 'module',
        warren: {
          id: 'com.e2e3.proxyowner',
          name: 'E2E3 代理账本插件',
          apiVersion: '4',
          runtime: 'host',
          host: 'host.mjs',
          permissions: ['environment.read', 'environment.write', 'storage.write'],
          contributes: {
            settings: [{ key: 'token', type: 'secret', label: 'Token' }],
            commands: [{ name: 'ping', summary: 'ping' }],
          },
        },
      }),
      'utf8',
    );
    writeFileSync(
      path.join(pluginDir, 'host.mjs'),
      'export default { async ping() { return { ok: true }; } };\n',
      'utf8',
    );

    const store = new Store(coreDir);
    await store.load();
    const envItem = store.create({ id: 'env-ledger', name: 'Ledger Env', proxy: origProxy });
    store.update(envItem.id, { trustedCa: origCa });
    const revertedEnvs = [];
    const managerStub = /** @type {import('../../src/main/environments.ts').EnvironmentManager} */ (
      /** @type {unknown} */ ({
        list: () => store.list(),
        get: (id) => store.get(id),
        memoryInputs: () => ({ environments: [], shellProcesses: [] }),
        revertPluginManagedConfigs: async (pluginId) => {
          const ids = store.revertPluginManagedConfigs(pluginId);
          revertedEnvs.push(...ids);
          return ids;
        },
      })
    );

    plugins = new PluginHost({
      root: path.join(coreDir, 'plugins'),
      manager: managerStub,
      store,
      db: store.database,
      appVersion: app.getVersion(),
      secretCipher: createAesCipher(),
      onChange: () => {},
    });
    await plugins.loadState();
    await plugins.install(`path:${pluginDir}`, { adminCaller: 'trusted-ui' });
    await plugins.enable('com.e2e3.proxyowner', { adminCaller: 'trusted-ui' });
    await plugins.setSetting('com.e2e3.proxyowner', 'token', secretCanary, { adminCaller: 'trusted-ui' });

    // 模拟插件接管代理与 CA（经 updateByPlugin 写入 proxy_before_plugin / ca_before_plugin 账本）
    store.updateByPlugin(envItem.id, 'com.e2e3.proxyowner', {
      proxy: pluginProxy,
      trustedCa: pluginCa,
    });
    const takenOver = store.configFor(envItem.id);
    check.equal(takenOver?.proxy, pluginProxy);
    check.equal(takenOver?.proxyOwnerPlugin, 'com.e2e3.proxyowner');
    await plugins.dispose();
    plugins = undefined;
    closeDatabases();

    // ② 启动实例 #1，然后 SIGKILL 模拟硬崩溃（故意残留脏 envd.sock）
    const inst1 = await startWarrenInstance(electronBin, subEnv, [], spawnedPids);
    activeChild = inst1.child;
    const pid1 = inst1.child.pid ?? 0;
    check.ok(existsSync(inst1.sockPath), '实例 #1 应创建 envd.sock');
    if (pid1 > 0) process.kill(pid1, 'SIGKILL');
    const killWaitEnd = Date.now() + 3_000;
    while (pid1 > 0 && isProcessAlive(pid1) && Date.now() < killWaitEnd) {
      await new Promise((r) => setTimeout(r, 50));
    }
    check.equal(isProcessAlive(pid1), false, 'SIGKILL 后实例 #1 必须退出');
    check.equal(existsSync(inst1.sockPath), true, '硬崩溃后磁盘应残留脏 envd.sock');

    // ③ 冷启动实例 #2：自动清理脏 envd.sock 恢复 RPC 服务
    const inst2 = await startWarrenInstance(electronBin, subEnv, [], spawnedPids);
    activeChild = inst2.child;
    const listRes = await runCli(['env', 'list', '--json'], subEnv, { cliPath: CLI_ENTRY });
    check.equal(listRes.code, 0, `实例 #2 RPC 应恢复: ${listRes.stderr}`);
    const envs = JSON.parse(listRes.stdout);
    check.ok(Array.isArray(envs) && envs.some((e) => e.id === 'env-ledger'), '恢复后应读到 env-ledger');

    // 停掉实例 #2 并确认彻底退出
    const pid2 = inst2.child.pid ?? 0;
    await terminateProcessGroup(inst2.child, [], 2_000);
    check.equal(isProcessAlive(pid2), false, '实例 #2 必须已彻底退出');
    activeChild = undefined;

    // ④ 正对照：确认 plugin_values 中确有 enc:v1: 密文；负对照：warren.db 与 -wal 零明文金丝雀
    const storeCipherCheck = new Store(coreDir);
    await storeCipherCheck.load();
    const secretRow = storeCipherCheck.database
      .prepare("SELECT value FROM plugin_values WHERE plugin_id = ? AND scope = 'secret' AND key = 'token'")
      .get('com.e2e3.proxyowner');
    const cipherValue = typeof secretRow?.value === 'string' ? secretRow.value : '';
    check.ok(cipherValue.startsWith('enc:v1:'), '正对照：plugin_values 必须实际存储 enc:v1: 密文');
    closeDatabases();
    check.equal(countCanaryInSqlite(coreDir, secretCanary), 0, 'warren.db 与 -wal 严禁出现明文 secret 金丝雀');

    // ⑤ 通过真实 PluginHost.disable 停用接管代理的插件，断言环境自动回滚至原代理 A + 原 CA
    const storeAfter = new Store(coreDir);
    await storeAfter.load();
    const revertedIds = [];
    const managerForDisable = /** @type {import('../../src/main/environments.ts').EnvironmentManager} */ (
      /** @type {unknown} */ ({
        list: () => storeAfter.list(),
        get: (id) => storeAfter.get(id),
        memoryInputs: () => ({ environments: [], shellProcesses: [] }),
        revertPluginManagedConfigs: async (pid) => {
          const ids = storeAfter.revertPluginManagedConfigs(pid);
          revertedIds.push(...ids);
          return ids;
        },
      })
    );
    plugins = new PluginHost({
      root: path.join(coreDir, 'plugins'),
      manager: managerForDisable,
      store: storeAfter,
      db: storeAfter.database,
      appVersion: app.getVersion(),
      secretCipher: createAesCipher(),
      onChange: () => {},
    });
    await plugins.loadState();
    await plugins.disable('com.e2e3.proxyowner', 'disable', { adminCaller: 'trusted-ui' });
    check.ok(revertedIds.includes('env-ledger'), 'PluginHost.disable 必须触发 env-ledger 回滚');
    const revertedEnv = storeAfter.configFor('env-ledger');
    check.equal(revertedEnv?.proxy, origProxy, '应自动回滚至原代理 A');
    check.equal(revertedEnv?.trustedCa, origCa, '应自动回滚至原 CA');
    check.equal(revertedEnv?.proxyOwnerPlugin, undefined, '归属插件标记应已清空');

    // 重新启用标记以验证下一步 --safe-mode 不改 plugins.enabled 且跳过激活
    storeAfter.database.prepare('UPDATE plugins SET enabled = 1 WHERE id = ?').run('com.e2e3.proxyowner');
    await plugins.dispose();
    plugins = undefined;
    const enabledBefore = storeAfter.database
      .prepare('SELECT id, enabled FROM plugins WHERE id = ?')
      .get('com.e2e3.proxyowner');
    check.equal(Number(enabledBefore?.enabled ?? 0), 1, '安全模式验证前插件应处于启用状态');
    closeDatabases();

    // ⑥ 验证 --safe-mode 启动跳过插件激活且不改 plugins.enabled
    for (const stale of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      rmSync(path.join(subWarrenHome, 'app', stale), { force: true });
    }
    rmSync(path.join(subWarrenHome, 'runtime', 'envd.sock'), { force: true });
    rmSync(path.join(subWarrenHome, 'runtime', 'runtime.json'), { force: true });
    const instSafe = await startWarrenInstance(electronBin, subEnv, ['--safe-mode'], spawnedPids);
    activeChild = instSafe.child;
    const safeRuntime = JSON.parse(readFileSync(instSafe.runtimePath, 'utf8'));
    check.equal(safeRuntime.pid, instSafe.child.pid, 'RPC 端点必须属于 --safe-mode 实例');
    const safeModeRes = await runCli(['plugin', 'list', '--json'], subEnv, { cliPath: CLI_ENTRY });
    check.equal(safeModeRes.code, 0);
    const safePlugins = JSON.parse(safeModeRes.stdout);
    const targetPlugin = safePlugins.find((p) => p.id === 'com.e2e3.proxyowner');
    check.ok(targetPlugin, '安全模式仍应保留插件记录');
    check.notEqual(
      targetPlugin.status,
      'running',
      `--safe-mode 下不得激活插件进程 (safeRuntime.pid=${safeRuntime.pid}, plugin=${JSON.stringify(targetPlugin)})`,
    );
    await terminateProcessGroup(instSafe.child, [], 2_000);
    activeChild = undefined;

    const storeSafeCheck = new Store(coreDir);
    await storeSafeCheck.load();
    const enabledAfterSafe = storeSafeCheck.database
      .prepare('SELECT enabled FROM plugins WHERE id = ?')
      .get('com.e2e3.proxyowner');
    check.equal(Number(enabledAfterSafe?.enabled ?? 0), 1, '--safe-mode 绝不得修改 plugins.enabled');
    closeDatabases();

    // ⑦ boot-sentinel.json 连续 >=2 次未完成 ready 自动触发安全模式并可干净退出恢复
    const sentinelDir = path.join(baseTmp, 'sentinel-home');
    mkdirSync(sentinelDir, { recursive: true });
    const boot1 = evaluateStartupSafety({ homeDir: sentinelDir, argv: [], env: {}, recordAttempt: true });
    check.equal(boot1.active, false);
    const boot2 = evaluateStartupSafety({ homeDir: sentinelDir, argv: [], env: {}, recordAttempt: true });
    check.equal(boot2.active, false);
    const boot3 = evaluateStartupSafety({ homeDir: sentinelDir, argv: [], env: {}, recordAttempt: true });
    check.equal(boot3.active, true, '连续 >=2 次未就绪必须自动触发安全模式');
    check.equal(boot3.reason, 'boot-crash-loop');
    markBootStable(sentinelDir);
    check.equal(readBootSentinel(sentinelDir).consecutiveUnreadyBoots, 0, '稳定就绪后应清零哨兵计数');
    const bootRecovered = evaluateStartupSafety({ homeDir: sentinelDir, argv: [], env: {}, recordAttempt: true });
    check.equal(bootRecovered.active, false, '清零后下次启动应正常退出安全模式');

    // 真实实例下写 boot-sentinel.json=2 验证冷启触发 core.safe_mode 事件
    writeFileSync(
      path.join(subWarrenHome, 'boot-sentinel.json'),
      JSON.stringify({ consecutiveUnreadyBoots: 2, lastAttemptAt: new Date().toISOString() }),
      'utf8',
    );
    const instLoop = await startWarrenInstance(electronBin, subEnv, [], spawnedPids);
    activeChild = instLoop.child;
    await terminateProcessGroup(instLoop.child, [], 2_000);
    activeChild = undefined;
    const storeLoop = new Store(coreDir);
    await storeLoop.load();
    const safeModeEvents = storeLoop.database
      .prepare("SELECT type, message FROM events WHERE type = 'core.safe_mode'")
      .all();
    check.ok(safeModeEvents.length >= 1, 'boot-sentinel>=2 真实冷启必须记录 core.safe_mode 事件');
    closeDatabases();

    emitE2eReport({
      ok: true,
      suite: 'e2e-3-crash-recovery-safemode-ledger',
      assertions,
      elapsedMs: Date.now() - startedAt,
      ports: [],
      spawnedPids,
    });
  } catch (err) {
    exitCode = 1;
    console.error('[e2e-3] FAILED:', err);
    emitE2eReport({
      ok: false,
      suite: 'e2e-3-crash-recovery-safemode-ledger',
      assertions,
      elapsedMs: Date.now() - startedAt,
      ports: [],
      spawnedPids,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (activeChild) {
      await terminateProcessGroup(activeChild, spawnedPids, 2_000);
    } else if (spawnedPids.length > 0) {
      await terminateProcessGroup(undefined, spawnedPids, 2_000);
    }
    try {
      await plugins?.dispose();
    } catch (err) {
      console.warn('[e2e-3] plugins dispose err:', err);
    }
    try {
      closeDatabases();
    } catch (err) {
      console.warn('[e2e-3] db close err:', err);
    }
    rmSync(baseTmp, { recursive: true, force: true });
    clearWatchdog();
    app.exit(exitCode);
  }
}

app
  .whenReady()
  .then(run)
  .catch((err) => {
    console.error('[e2e-3] UNCAUGHT:', err);
    clearWatchdog();
    app.exit(1);
  });
