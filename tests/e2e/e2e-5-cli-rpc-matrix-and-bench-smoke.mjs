/**
 * E2E-5：真实子进程 CLI/RPC 全矩阵（12 命令组 + 7 顶层命令，人类可读与 --json 零裸 undefined/[object Object]）、
 *        PROTOCOL_MISMATCH / batch / exec / flow 端到端闭环、
 *        bin/ 独立复制至 os.tmpdir() 空目录 + NODE_PATH=/nonexistent 脱离源码运行、
 *        以及 scripts/verify/agent-efficiency-bench.mjs（5/5 场景）冒烟校验。
 *
 * 预算：75s（首行注册内层看门狗，Chromium 吞 SIGALRM）。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import {
  REPO_ROOT,
  assertSuiteIsolatedHome,
  emitE2eReport,
  installInnerWatchdog,
  readJsonSafe,
  registerTrackedPid,
  resolveElectronBinary,
  runCli,
  terminateProcessGroup,
  waitForFile,
} from './e2e-harness.mjs';
import { startTargetHttpServer } from './e2e-servers.mjs';
import { SUBS, TOP_LEVEL } from '../../bin/commands.mjs';

assertSuiteIsolatedHome();
const clearWatchdog = installInnerWatchdog('e2e-5-cli-rpc-matrix-and-bench-smoke', 75_000, app);
app.on('window-all-closed', () => {});

// 合法 1x1 PNG 二进制（用于验证 shot diff 命令组）
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** @param {string} output @param {string} label */
function assertCleanOutput(output, label) {
  assert.ok(!output.includes('undefined'), `${label} 输出不得包含裸 undefined:\n${output.slice(0, 400)}`);
  assert.ok(!output.includes('[object Object]'), `${label} 输出不得包含裸 [object Object]:\n${output.slice(0, 400)}`);
}

/**
 * 向真实 envd.sock 发送错误协议版本 RPC 请求，核验服务端对写操作硬拒返回 PROTOCOL_MISMATCH。
 * @param {string} sockPath
 * @param {string} token
 * @param {string} method
 * @param {Record<string, unknown>} params
 */
function sendProtocolMismatch(sockPath, token, method, params) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(sockPath);
    let buf = '';
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error('PROTOCOL_MISMATCH 探针超时'));
    }, 5_000);
    timer.unref();
    client.once('connect', () => {
      client.write(`${JSON.stringify({ id: 'pm-1', token, protocolVersion: 999, method, params })}\n`);
    });
    client.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        client.end();
        resolve(JSON.parse(buf.slice(0, nl)));
      }
    });
    client.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** @param {string} scriptPath @param {NodeJS.ProcessEnv} env */
function runNodeScript(scriptPath, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd: REPO_ROOT,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`脚本超时: ${scriptPath}`));
    }, 30_000);
    timer.unref();
    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function run() {
  let assertions = 0;
  const check = {
    equal(a, b, msg) {
      assertions += 1;
      assert.equal(a, b, msg);
    },
    ok(v, msg) {
      assertions += 1;
      assert.ok(v, msg);
    },
  };

  const startedAt = Date.now();
  // macOS Unix socket sun_path 硬限 104 字节，使用短临时目录确保 runtime/envd.sock 路径 < 60 字节
  const shortTmpRoot = process.platform === 'darwin' && os.tmpdir().length > 20 ? '/tmp' : os.tmpdir();
  const baseTmp = mkdtempSync(path.join(shortTmpRoot, 'we5-'));
  const warrenHome = path.join(baseTmp, 'wh');
  const homeDir = path.join(baseTmp, 'h');
  const xdgDir = path.join(baseTmp, 'x');
  const tmpDir = path.join(baseTmp, 't');
  const isolatedBinParent = path.join(baseTmp, 'cli');
  const isolatedBin = path.join(isolatedBinParent, 'bin');
  const fakePluginDir = path.join(baseTmp, 'cp');
  for (const d of [warrenHome, homeDir, xdgDir, tmpDir, isolatedBinParent, fakePluginDir]) {
    mkdirSync(d, { recursive: true });
  }

  /** @type {NodeJS.ProcessEnv} */
  const cliEnv = {
    ...process.env,
    WARREN_HOME: warrenHome,
    HOME: homeDir,
    XDG_CONFIG_HOME: xdgDir,
    TMPDIR: tmpDir,
    WARREN_BACKGROUND: '1',
    WARREN_RESTORE: '0',
  };

  /** @type {number[]} */
  const spawnedPids = [];
  /** @type {number[]} */
  const ports = [];
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let daemon;
  /** @type {Awaited<ReturnType<typeof startTargetHttpServer>> | undefined} */
  let target;
  let exitCode = 0;

  try {
    // 验证 commands.mjs 唯一真源为 12 命令组 + 7 顶层命令
    check.equal(Object.keys(SUBS).length, 12, 'CLI 应为 12 个命令组');
    check.equal(TOP_LEVEL.length, 7, 'CLI 应为 7 个顶层命令');

    target = await startTargetHttpServer();
    ports.push(target.port);

    const electronBin = resolveElectronBinary();
    daemon = spawn(electronBin, [REPO_ROOT, '--use-mock-keychain'], {
      cwd: REPO_ROOT,
      detached: process.platform !== 'win32',
      env: cliEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (daemon.pid) {
      spawnedPids.push(daemon.pid);
      registerTrackedPid(daemon.pid);
    }
    const sockPath = path.join(warrenHome, 'runtime', 'envd.sock');
    const runtimePath = path.join(warrenHome, 'runtime', 'runtime.json');
    check.ok(await waitForFile(sockPath, daemon, 25_000), 'envd.sock 应就绪');
    check.ok(await waitForFile(runtimePath, daemon, 5_000), 'runtime.json 应就绪');

    // ① 独立复制 bin/ 至空目录并在 NODE_PATH=/nonexistent 下脱离源码运行
    cpSync(path.join(REPO_ROOT, 'bin'), isolatedBin, { recursive: true });
    const standaloneCli = path.join(isolatedBin, 'warren.mjs');
    const standaloneEnv = { ...cliEnv, NODE_PATH: '/nonexistent' };
    const stHelp = await runCli(['help'], standaloneEnv, { cliPath: standaloneCli, cwd: isolatedBinParent });
    check.equal(stHelp.code, 0, `独立 bin/ help 应 EXIT 0: ${stHelp.stderr}`);
    assertCleanOutput(stHelp.stdout, 'standalone help');
    assertions += 1;
    const stList = await runCli(['env', 'list', '--json'], standaloneEnv, {
      cliPath: standaloneCli,
      cwd: isolatedBinParent,
    });
    check.equal(stList.code, 0, `独立 bin/ env list 应 EXIT 0: ${stList.stderr}`);
    assertCleanOutput(stList.stdout, 'standalone env list --json');
    assertions += 1;
    check.ok(Array.isArray(JSON.parse(stList.stdout)));

    // ② PROTOCOL_MISMATCH 硬门验证（写方法硬拒；读方法放行并带 protocolWarning）
    const runtime = readJsonSafe(runtimePath);
    check.ok(typeof runtime?.token === 'string' && runtime.token.length > 0, 'runtime.json 应包含 token');
    const mismatchWrite = await sendProtocolMismatch(sockPath, runtime.token, 'env.create', {
      id: 'pm-should-reject',
      name: 'Should Reject',
    });
    check.equal(mismatchWrite.ok, false, '不兼容协议版本的写请求必须硬拒');
    check.equal(mismatchWrite.error?.code, 'PROTOCOL_MISMATCH', '错误码必须为 PROTOCOL_MISMATCH');
    const mismatchRead = await sendProtocolMismatch(sockPath, runtime.token, 'env.list', {});
    check.equal(mismatchRead.ok, true, '只读诊断请求应放行并附告警');
    check.ok(typeof mismatchRead.protocolWarning === 'string' && mismatchRead.protocolWarning.length > 0);

    // ③ 核心 12 命令组 + 7 顶层命令矩阵（同时校验人类可读与 --json）
    const grp = await runCli(['group', 'create', 'e2e5-grp', '--json'], cliEnv);
    check.equal(grp.code, 0);
    const groupId = JSON.parse(grp.stdout).id;

    const envCreate = await runCli(
      ['env', 'create', 'e2e5-env', `--group=${groupId}`, `--start-url=${target.url}/storage`, '--json'],
      cliEnv,
    );
    check.equal(envCreate.code, 0, envCreate.stderr);

    const startRes = await runCli(['env', 'start', 'e2e5-env', '--json'], cliEnv);
    check.equal(startRes.code, 0, startRes.stderr);

    const pngA = path.join(baseTmp, 'shot-a.png');
    const pngB = path.join(baseTmp, 'shot-b.png');
    const tinyPng = Buffer.from(TINY_PNG_B64, 'base64');
    writeFileSync(pngA, tinyPng);
    writeFileSync(pngB, tinyPng);

    // 覆盖全部 12 命令组 + 7 顶层命令（含 shot diff / events / evidence）
    const matrix = [
      ['env', 'list'],
      ['env', 'status'],
      ['group', 'list'],
      ['tab', 'list', 'e2e5-env'],
      ['browser', 'info', 'e2e5-env'],
      ['net', 'rules', 'e2e5-env'],
      ['extension', 'list', 'e2e5-env'],
      ['shot', 'diff', pngA, pngB],
      ['notes', 'list'],
      ['flow', 'list'],
      ['skills', 'status'],
      ['plugin', 'list'],
      ['plugin', 'safe-mode', 'status'],
      ['system', 'memory'],
      ['events', 'e2e5-env'],
      ['evidence', 'capture', 'e2e5-env', '--no-screenshot'],
      ['methods'],
      ['help'],
      ['call', 'env.list'],
    ];

    for (const cmd of matrix) {
      const human = await runCli(cmd, cliEnv);
      check.equal(human.code, 0, `人类输出失败 warren ${cmd.join(' ')}: ${human.stderr}`);
      assertCleanOutput(human.stdout, `warren ${cmd.join(' ')}`);
      assertions += 1;
      if (cmd[0] !== 'help') {
        const json = await runCli([...cmd, '--json'], cliEnv);
        check.equal(json.code, 0, `JSON 输出失败 warren ${cmd.join(' ')} --json: ${json.stderr}`);
        assertCleanOutput(json.stdout, `warren ${cmd.join(' ')} --json`);
        JSON.parse(json.stdout);
        assertions += 2;
      }
    }

    // plugin doctor / pack / safe-mode 闭环
    writeFileSync(
      path.join(fakePluginDir, 'package.json'),
      JSON.stringify({
        name: 'warren-plugin-e2e5',
        version: '0.1.0',
        type: 'module',
        warren: {
          id: 'com.e2e5.cli',
          name: 'E2E5 CLI',
          apiVersion: '4',
          runtime: 'host',
          host: 'host.mjs',
          permissions: ['environment.read'],
          contributes: { commands: [{ name: 'ping', summary: 'ping' }] },
        },
      }),
      'utf8',
    );
    writeFileSync(
      path.join(fakePluginDir, 'host.mjs'),
      'export default { async ping() { return { ok: true }; } };\n',
      'utf8',
    );
    const docRes = await runCli(['plugin', 'doctor', fakePluginDir, '--json'], cliEnv);
    check.equal(docRes.code, 0, docRes.stderr);
    assertCleanOutput(docRes.stdout, 'plugin doctor --json');
    assertions += 1;
    check.equal(JSON.parse(docRes.stdout).ok, true);
    const packPath = path.join(baseTmp, 'e2e5.tgz');
    const packRes = await runCli(['plugin', 'pack', fakePluginDir, `--out=${packPath}`, '--json'], cliEnv);
    check.equal(packRes.code, 0, packRes.stderr);
    assertCleanOutput(packRes.stdout, 'plugin pack --json');
    assertions += 1;

    // ④ batch / exec / flow 端到端闭环
    const batchRes = await runCli(['batch', 'e2e5-env', '--json'], cliEnv, {
      input: `get url\nsnapshot --interactive\n`,
    });
    check.equal(batchRes.code, 0, `batch 失败: ${batchRes.stderr} ${batchRes.stdout}`);
    assertCleanOutput(batchRes.stdout, 'batch');
    assertions += 1;

    const execRes = await runCli(['exec', 'e2e5-env', '--json'], cliEnv, {
      input: `const info = await page.info(); state.seen = info.url; return { seen: state.seen };`,
    });
    check.equal(execRes.code, 0, `exec 失败: ${execRes.stderr} ${execRes.stdout}`);
    assertCleanOutput(execRes.stdout, 'exec --json');
    assertions += 1;
    const execJson = JSON.parse(execRes.stdout);
    const seenUrl = execJson?.value?.seen ?? execJson?.result?.seen ?? execJson?.seen ?? '';
    check.ok(
      typeof seenUrl === 'string' && seenUrl.includes('127.0.0.1'),
      `exec 应返回目标 URL (actual=${execRes.stdout.slice(0, 300)})`,
    );

    const flowSave = await runCli(
      ['flow', 'save', 'e2e5-echo', `${target.url}/echo?q={{q}}`, '--param=q=hello', '--json'],
      cliEnv,
    );
    check.equal(flowSave.code, 0, `flow save 失败: ${flowSave.stderr}`);
    assertCleanOutput(flowSave.stdout, 'flow save --json');
    assertions += 1;
    const flowRun = await runCli(['flow', 'run', 'e2e5-env', 'e2e5-echo', '--param=q=world', '--json'], cliEnv);
    check.equal(flowRun.code, 0, `flow run 失败: ${flowRun.stderr} ${flowRun.stdout}`);
    assertCleanOutput(flowRun.stdout, 'flow run');
    assertions += 1;

    // 清理测试环境
    await runCli(['env', 'stop', 'e2e5-env', '--json'], cliEnv);
    await runCli(['env', 'remove', 'e2e5-env', '--json'], cliEnv);
    await runCli(['group', 'remove', groupId, '--json'], cliEnv);

    // ⑤ scripts/verify/agent-efficiency-bench.mjs（5/5 场景冒烟）
    const benchRes = await runNodeScript(
      path.join(REPO_ROOT, 'scripts', 'verify', 'agent-efficiency-bench.mjs'),
      cliEnv,
    );
    check.equal(benchRes.code, 0, `agent-efficiency-bench 失败: ${benchRes.stderr}`);
    const benchStart = benchRes.stdout.indexOf('{\n  "benchmark":');
    const benchRaw = benchStart >= 0 ? benchRes.stdout.slice(benchStart) : benchRes.stdout;
    const benchJson = JSON.parse(benchRaw);
    check.equal(benchJson.scenarios?.length, 5, 'efficiency bench 应跑通 5/5 场景');
    const [scDelta, scFold, scConc, scResume, scFlow] = benchJson.scenarios;
    check.ok(
      typeof scDelta?.tokenReductionPct === 'number' &&
        scDelta.tokenReductionPct > 0 &&
        scDelta.turnsAfter < scDelta.turnsBefore,
      `场景 1 效率指标未达标: ${JSON.stringify(scDelta)}`,
    );
    check.ok(
      typeof scFold?.tokenReductionPct === 'number' && scFold.tokenReductionPct > 0,
      `场景 2 压缩指标未达标: ${JSON.stringify(scFold)}`,
    );
    const speedup = Number.parseFloat(String(scConc?.speedup ?? '0'));
    check.ok(Number.isFinite(speedup) && speedup > 1, `场景 3 并发加速比必须 > 1: ${JSON.stringify(scConc)}`);
    check.ok(
      typeof scResume?.reworkPagesAfter === 'number' &&
        typeof scResume?.reworkPagesBefore === 'number' &&
        scResume.reworkPagesAfter <= scResume.reworkPagesBefore &&
        scResume.reworkPagesAfter === 0,
      `场景 4 续跑返工页数未达标: ${JSON.stringify(scResume)}`,
    );
    check.ok(scFlow?.turnsAfter < scFlow?.turnsBefore, `场景 5 复跑回合数未达标: ${JSON.stringify(scFlow)}`);

    emitE2eReport({
      ok: true,
      suite: 'e2e-5-cli-rpc-matrix-and-bench-smoke',
      assertions,
      elapsedMs: Date.now() - startedAt,
      benchScenarios: benchJson.scenarios.length,
      ports,
      spawnedPids,
    });
  } catch (err) {
    exitCode = 1;
    console.error('[e2e-5] FAILED:', err);
    emitE2eReport({
      ok: false,
      suite: 'e2e-5-cli-rpc-matrix-and-bench-smoke',
      assertions,
      elapsedMs: Date.now() - startedAt,
      ports,
      spawnedPids,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (daemon) {
      await terminateProcessGroup(daemon, spawnedPids, 2_000);
    }
    await target?.close();
    rmSync(baseTmp, { recursive: true, force: true });
    clearWatchdog();
    app.exit(exitCode);
  }
}

app
  .whenReady()
  .then(run)
  .catch((err) => {
    console.error('[e2e-5] UNCAUGHT:', err);
    clearWatchdog();
    app.exit(1);
  });
