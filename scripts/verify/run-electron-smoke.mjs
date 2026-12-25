#!/usr/bin/env node
/**
 * 强隔离双空间 Electron 冒烟入口。
 *
 * 用法：
 *   node scripts/verify/run-electron-smoke.mjs --self-check       # 默认：<2s 完成靶场与隔离目录自检
 *   node scripts/verify/run-electron-smoke.mjs --electron         # 基于隔离 WARREN_HOME 拉起短链 Electron 会话
 *   node scripts/verify/run-electron-smoke.mjs --probe-baseline   # 输出靶场自检与主进程构建产物探针状态
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createIsolatedHarness } from '../../tests/smoke-electron/harness.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MAIN_BUNDLE = path.join(REPO_ROOT, '.vite', 'build', 'main.cjs');
const require = createRequire(import.meta.url);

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

async function waitForFile(filePath, child, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    if (child.exitCode !== null) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

async function runSelfCheck() {
  const startedAt = Date.now();
  let capturedHome = '';
  let capturedPort = 0;

  const harness = await createIsolatedHarness({ watchdogMs: 15_000 });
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
    const stats = await statsRes.json();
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

  return {
    mode: 'self-check',
    ok: true,
    elapsedMs: Date.now() - startedAt,
    mainBundleBuilt: existsSync(MAIN_BUNDLE),
    isolatedHomeCleaned: true,
    portReleased: true,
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

async function runElectronSmoke() {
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
  const harness = await createIsolatedHarness({ watchdogMs: 60_000 });
  const sockPath = path.join(harness.warrenHome, 'runtime', 'envd.sock');
  let socketReady = false;
  let stderrTail = '';

  try {
    const isolatedHome = path.join(harness.warrenHome, 'home');
    mkdirSync(isolatedHome, { recursive: true });
    const child = harness.trackChild(
      spawn(electronBin, [REPO_ROOT], {
        cwd: REPO_ROOT,
        detached: process.platform !== 'win32',
        env: {
          ...process.env,
          HOME: isolatedHome,
          ...(process.platform === 'win32' ? { USERPROFILE: isolatedHome } : {}),
          WARREN_HOME: harness.warrenHome,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      }),
    );
    child.stderr?.on('data', (chunk) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-2048);
    });

    socketReady = await waitForFile(sockPath, child, 20_000);
    if (!socketReady) {
      throw new Error(
        `Electron 冒烟会话未在 20s 内拉起 envd.sock（exitCode=${String(child.exitCode)}）${stderrTail ? `：${stderrTail.trim()}` : ''}`,
      );
    }

    const summary = {
      mode: 'electron',
      ok: true,
      elapsedMs: Date.now() - startedAt,
      socketReady,
      fixtureUrl: harness.fixtureUrl,
    };
    console.log(JSON.stringify(summary));
  } finally {
    await harness.close();
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--electron')) {
    await runElectronSmoke();
    return;
  }

  const result = await runSelfCheck();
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
