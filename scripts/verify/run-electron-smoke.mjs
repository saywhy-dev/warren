#!/usr/bin/env node
/**
 * 强隔离双空间 Electron 冒烟与 9 条跨模块/跨进程回归链固化入口。
 *
 * 用法：
 *   node scripts/verify/run-electron-smoke.mjs --self-check       # 默认：隔离底座自检 + 9 条必测回归链（零 skip）
 *   node scripts/verify/run-electron-smoke.mjs --electron         # 有桌面显示环境与打包产物时跑真实 Electron + Unix Socket RPC；无 GUI 自动回退 --self-check
 *   node scripts/verify/run-electron-smoke.mjs --probe-baseline   # 输出靶场自检、9 链与主进程构建产物探针状态
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertIsolatedWarrenHome, createIsolatedHarness } from '../../tests/smoke-electron/harness.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MAIN_BUNDLE = path.join(REPO_ROOT, '.vite', 'build', 'main.cjs');
const CLI_ENTRY = path.join(REPO_ROOT, 'bin', 'warren.mjs');
const NINE_CHAINS_TEST = path.join(REPO_ROOT, 'tests', 'w5-nine-chains-regression.test.ts');
const SMOKE_WATCHDOG_MS = 120_000;
const require = createRequire(import.meta.url);

function hasDesktopDisplay() {
  if (process.env.WARREN_FORCE_HEADLESS === '1') return false;
  if (process.platform === 'darwin' || process.platform === 'win32') return true;
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

function parseOptionalWarrenHome(argv) {
  for (const arg of argv) {
    if (arg.startsWith('--warren-home=')) {
      const value = arg.slice('--warren-home='.length);
      return assertIsolatedWarrenHome(value);
    }
  }
  if (process.env.WARREN_SMOKE_HOME !== undefined && process.env.WARREN_SMOKE_HOME !== '') {
    return assertIsolatedWarrenHome(process.env.WARREN_SMOKE_HOME);
  }
  return undefined;
}

function isPortClosed(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (closed) => {
      socket.destroy();
      resolve(closed);
    };
    socket.setTimeout(300, () => done(true));
    socket.once('connect', () => done(false));
    socket.once('error', () => done(true));
  });
}

function isProcessAlive(pid) {
  if (typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !(typeof err === 'object' && err !== null && 'code' in err && err.code === 'ESRCH');
  }
}

async function waitForFile(filePath, child, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    if (child.exitCode !== null) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

async function runNineChainsSuite() {
  const startedAt = Date.now();
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ['--test', '--test-reporter=tap', NINE_CHAINS_TEST],
    {
      cwd: REPO_ROOT,
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env },
    },
  );
  const combined = `${stdout}\n${stderr}`;
  const readCount = (label) => {
    const match = combined.match(new RegExp(`^# ${label}\\s+(\\d+)\\s*$`, 'm'));
    return match ? Number(match[1]) : -1;
  };
  const tests = readCount('tests');
  const pass = readCount('pass');
  const fail = readCount('fail');
  const skipped = readCount('skipped');
  assert.ok(tests >= 9, `9 条回归链预期至少 9 条测试，实际 tests=${tests}\n${combined.slice(-2000)}`);
  assert.equal(fail, 0, `9 条回归链存在失败用例: fail=${fail}\n${combined.slice(-2000)}`);
  assert.equal(skipped, 0, `9 条回归链严禁跳过任何用例: skipped=${skipped}\n${combined.slice(-2000)}`);
  assert.equal(pass, tests, `9 条回归链通过数与总数不一致: pass=${pass}, tests=${tests}`);
  return { tests, pass, fail, skipped, elapsedMs: Date.now() - startedAt };
}

async function runSelfCheck(customWarrenHome) {
  const startedAt = Date.now();
  let capturedHome = '';
  let capturedPort = 0;

  const harness = await createIsolatedHarness({
    warrenHome: customWarrenHome,
    watchdogMs: SMOKE_WATCHDOG_MS,
  });
  try {
    capturedHome = harness.warrenHome;
    capturedPort = harness.port;

    const realDefaultHome = path.resolve(os.homedir(), '.warren');
    assert.notEqual(path.resolve(harness.warrenHome), realDefaultHome);

    const personRes = await fetch(harness.urls.person);
    assert.equal(personRes.status, 200);
    const personHtml = await personRes.text();
    assert.match(personHtml, /<title>Person Space Fixture<\/title>/);
    assert.match(personHtml, /#dc2626/);
    assert.match(personHtml, /id="draft-note"/);

    const agentRes = await fetch(harness.urls.agent);
    assert.equal(agentRes.status, 200);
    const agentHtml = await agentRes.text();
    assert.match(agentHtml, /<title>Agent Space Fixture<\/title>/);
    assert.match(agentHtml, /#2563eb/);
    assert.match(agentHtml, /id="agent-form"/);

    const submitRes = await fetch(harness.urls.submit, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'self-check' }),
    });
    assert.equal(submitRes.status, 200);

    const statsRes = await fetch(harness.urls.stats);
    assert.equal(statsRes.status, 200);
    const stats = /** @type {{ personReloadCount?: number, agentReloadCount?: number, submitCount?: number }} */ (
      await statsRes.json()
    );
    assert.equal(stats.personReloadCount, 1);
    assert.equal(stats.agentReloadCount, 1);
    assert.equal(stats.submitCount, 1);

    const delayedRes = await fetch(`${harness.urls.delayed}?ms=20`);
    assert.equal(delayedRes.status, 200);
    const delayedHtml = await delayedRes.text();
    assert.match(delayedHtml, /delayed 20ms/);
  } finally {
    await harness.close();
  }

  assert.equal(existsSync(capturedHome), false, 'close() 后隔离目录应已清理');
  assert.equal(await isPortClosed(capturedPort), true, 'close() 后靶场端口应已释放');

  const nineChains = await runNineChainsSuite();

  return {
    mode: 'self-check',
    ok: true,
    elapsedMs: Date.now() - startedAt,
    mainBundleBuilt: existsSync(MAIN_BUNDLE),
    isolatedHomeCleaned: true,
    portReleased: true,
    nineChains,
  };
}

function resolveElectronBinary() {
  try {
    const bin = require('electron');
    if (typeof bin === 'string' && existsSync(bin)) return bin;
  } catch {
    // 回落到 node_modules/.bin/electron
  }
  const localBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'electron');
  return existsSync(localBin) ? localBin : null;
}

async function runCliJson(args, env) {
  const { stdout } = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    timeout: 25_000,
    maxBuffer: 4 * 1024 * 1024,
    env,
  });
  const trimmed = stdout.trim();
  return trimmed ? JSON.parse(trimmed) : null;
}

async function runElectronSmoke(customWarrenHome) {
  if (!hasDesktopDisplay()) {
    const fallback = await runSelfCheck(customWarrenHome);
    console.log(
      JSON.stringify({
        ...fallback,
        mode: 'electron',
        environmentMode: 'headless-fallback',
        reason: '未检测到可用桌面显示服务器（DISPLAY/WAYLAND_DISPLAY），已自动执行 --self-check + 9 链核验',
      }),
    );
    return;
  }
  if (!existsSync(MAIN_BUNDLE)) {
    console.error(`[smoke] 未找到主进程构建产物：${MAIN_BUNDLE}`);
    console.error(
      '[smoke] 请先运行一次 `npm start`（或 `npx electron-forge package`）生成 .vite/build/main.cjs 后重试。',
    );
    process.exitCode = 2;
    return;
  }
  const electronBin = resolveElectronBinary();
  if (!electronBin) {
    console.error('[smoke] 未找到本地 Electron 可执行文件，请先安装项目依赖（npm ci / npm install）。');
    process.exitCode = 2;
    return;
  }

  const startedAt = Date.now();
  const harness = await createIsolatedHarness({
    warrenHome: customWarrenHome,
    watchdogMs: SMOKE_WATCHDOG_MS,
  });
  const capturedHome = harness.warrenHome;
  const capturedPort = harness.port;
  const sockPath = path.join(harness.warrenHome, 'runtime', 'envd.sock');
  const runtimePath = path.join(harness.warrenHome, 'runtime', 'runtime.json');
  const isolatedHome = path.join(harness.warrenHome, 'home');
  let childPid = 0;
  let socketReady = false;
  let stderrTail = '';
  const rpcSteps = [];
  const childEnv = {
    ...process.env,
    HOME: isolatedHome,
    ...(process.platform === 'win32' ? { USERPROFILE: isolatedHome } : {}),
    WARREN_HOME: harness.warrenHome,
    WARREN_BACKGROUND: '1',
  };

  try {
    mkdirSync(isolatedHome, { recursive: true });
    const child = harness.trackChild(
      spawn(electronBin, [REPO_ROOT, '--use-mock-keychain'], {
        cwd: REPO_ROOT,
        detached: process.platform !== 'win32',
        env: childEnv,
        stdio: ['ignore', 'ignore', 'pipe'],
      }),
    );
    childPid = child.pid ?? 0;
    child.stderr?.on('data', (chunk) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-2048);
    });

    socketReady = (await waitForFile(sockPath, child, 25_000)) && (await waitForFile(runtimePath, child, 5_000));
    if (!socketReady) {
      throw new Error(
        `Electron 冒烟会话未在 25s 内拉起 envd.sock/runtime.json（exitCode=${String(child.exitCode)}）${stderrTail ? `：${stderrTail.trim()}` : ''}`,
      );
    }

    const envList = await runCliJson(['env', 'list', '--json'], childEnv);
    assert.ok(Array.isArray(envList));
    rpcSteps.push('env.list');

    const group = await runCliJson(['group', 'create', 'smoke-grp', '--json'], childEnv);
    assert.ok(group?.id);
    rpcSteps.push('group.create');

    const created = await runCliJson(
      ['env', 'create', 'smoke-env', `--group=${group.id}`, `--start-url=${harness.urls.agent}`, '--json'],
      childEnv,
    );
    assert.equal(created?.id, 'smoke-env');
    assert.equal(created?.groupId, group.id);
    rpcSteps.push('env.create');

    await runCliJson(['env', 'start', 'smoke-env', '--json'], childEnv);
    rpcSteps.push('env.start');

    const snapshot = await runCliJson(['browser', 'snapshot', 'smoke-env', '--json'], childEnv);
    assert.ok(snapshot && typeof snapshot === 'object');
    rpcSteps.push('browser.snapshot');

    await runCliJson(['env', 'stop', 'smoke-env', '--json'], childEnv);
    rpcSteps.push('env.stop');

    await runCliJson(['env', 'remove', 'smoke-env', '--json'], childEnv);
    rpcSteps.push('env.remove');

    await runCliJson(['group', 'remove', group.id, '--json'], childEnv);
    rpcSteps.push('group.remove');
  } finally {
    await harness.close();
  }

  assert.equal(isProcessAlive(childPid), false, `Electron 进程 pid=${childPid} 退出后不得残留`);
  assert.equal(existsSync(capturedHome), false, 'close() 后隔离目录应已清理');
  assert.equal(await isPortClosed(capturedPort), true, 'close() 后靶场端口应已释放');

  console.log(
    JSON.stringify({
      mode: 'electron',
      environmentMode: 'desktop-electron',
      ok: true,
      elapsedMs: Date.now() - startedAt,
      socketReady,
      rpcSteps,
      residualChildProcesses: 0,
      isolatedHomeCleaned: true,
      portReleased: true,
      fixtureUrl: harness.fixtureUrl,
    }),
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const customWarrenHome = parseOptionalWarrenHome(argv);

  if (args.has('--electron')) {
    await runElectronSmoke(customWarrenHome);
    return;
  }

  const result = await runSelfCheck(customWarrenHome);
  if (args.has('--probe-baseline')) {
    console.log(JSON.stringify({ ...result, mode: 'probe-baseline', mainBundlePath: MAIN_BUNDLE }));
    return;
  }
  console.log(JSON.stringify(result));
}

main().catch((error) => {
  console.error('[smoke] 执行失败：', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
