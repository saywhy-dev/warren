/**
 * Phase G2-W2 常驻 Electron 复杂持续 E2E 公共底座（纯 Node，零顶层 `electron` 导入）。
 *
 * - 强隔离沙箱：复用 `assertIsolatedWarrenHome`，将 `WARREN_HOME` / `HOME` / `XDG_CONFIG_HOME` / `TMPDIR`
 *   全部指向短路径临时目录（避开 macOS `sun_path` 104B 上限），绝不触碰宿主机 `~/.warren`；
 * - 实时落盘追踪账本：`WARREN_E2E_TRACK_FILE` 在 `spawn()` / `listen()` 瞬间同步追加 PID/端口，
 *   即使 suite 超时或崩溃未输出 `REPORT_PREFIX`，外层 `finally` 仍可按账本无条件整组收割并验 `ESRCH`；
 * - 双层防死锁看门狗：内层自杀器 + 外层进程组收割器（POSIX 上无条件 `kill(-pgid, SIGTERM → 2s → SIGKILL)`）；
 * - 等待 `'close'`（配 `'exit'` 后短 drain 兜底），防止 stdout 尾块丢失；
 * - 构建产物新鲜度预检（含 `vite.*.config.mjs`）与官方离线插件校验。
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertIsolatedWarrenHome } from '../smoke-electron/harness.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
export const CLI_ENTRY = path.join(REPO_ROOT, 'bin', 'warren.mjs');
export const REPORT_PREFIX = '__WARREN_E2E_REPORT__:';
const TRACK_FILE_ENV = 'WARREN_E2E_TRACK_FILE';

/**
 * 安装 Electron 主脚本内层硬看门狗（必须在脚本首行尽早调用，Chromium 会吞 SIGALRM）。
 * @param {string} label
 * @param {number} budgetMs
 * @param {{ exit: (code?: number) => void } | undefined} electronApp
 */
export function installInnerWatchdog(label, budgetMs, electronApp) {
  const timer = setTimeout(() => {
    console.error(`[e2e-watchdog] inner timeout (${label}, budget=${budgetMs}ms)`);
    try {
      electronApp?.exit(1);
    } catch (err) {
      console.warn('[e2e-watchdog] app.exit failed:', err instanceof Error ? err.message : String(err));
    }
    process.exit(1);
  }, budgetMs);
  timer.unref();
  return () => clearTimeout(timer);
}

/**
 * 在 suite 入口强校验 `WARREN_HOME` 沙箱隔离（支持单文件直跑）。
 * @param {string} [candidate]
 */
export function assertSuiteIsolatedHome(candidate) {
  const value = candidate ?? process.env.WARREN_HOME;
  if (typeof value === 'string' && value.trim()) {
    return assertIsolatedWarrenHome(value);
  }
  return null;
}

/**
 * 同步追加记录子进程 PID 至外层追踪账本文件（超时/崩溃亦不会丢）。
 * @param {number | undefined} pid
 */
export function registerTrackedPid(pid) {
  if (!Number.isInteger(pid) || (pid ?? 0) <= 0) return;
  const trackFile = process.env[TRACK_FILE_ENV];
  if (!trackFile) return;
  try {
    appendFileSync(trackFile, `PID:${pid}\n`, 'utf8');
  } catch (err) {
    console.warn('[e2e-harness] registerTrackedPid failed:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * 同步追加记录临时监听端口至外层追踪账本文件。
 * @param {number | undefined} port
 */
export function registerTrackedPort(port) {
  if (!Number.isInteger(port) || (port ?? 0) <= 0) return;
  const trackFile = process.env[TRACK_FILE_ENV];
  if (!trackFile) return;
  try {
    appendFileSync(trackFile, `PORT:${port}\n`, 'utf8');
  } catch (err) {
    console.warn('[e2e-harness] registerTrackedPort failed:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * @param {string} trackFile
 * @returns {{ pids: number[]; ports: number[] }}
 */
function readTrackLedger(trackFile) {
  const pids = new Set();
  const ports = new Set();
  if (!existsSync(trackFile)) return { pids: [], ports: [] };
  const raw = readFileSync(trackFile, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('PID:')) {
      const n = Number(line.slice(4).trim());
      if (Number.isInteger(n) && n > 0) pids.add(n);
    } else if (line.startsWith('PORT:')) {
      const n = Number(line.slice(5).trim());
      if (Number.isInteger(n) && n > 0) ports.add(n);
    }
  }
  return { pids: [...pids], ports: [...ports] };
}

/** @param {string} prefix */
export function createE2eSandbox(prefix = 'we-') {
  // macOS Unix domain socket (sun_path) 上限为 104 字节，优先使用较短的临时根目录避免 envd.sock listen EINVAL
  const tmpBase = process.platform === 'darwin' && os.tmpdir().length > 20 ? '/tmp' : os.tmpdir();
  const rootDir = assertIsolatedWarrenHome(mkdtempSync(path.join(tmpBase, prefix)));
  const warrenHome = assertIsolatedWarrenHome(path.join(rootDir, 'wh'));
  const homeDir = path.join(rootDir, 'h');
  const xdgConfigHome = path.join(rootDir, 'x');
  const tmpDir = path.join(rootDir, 't');
  const trackFile = path.join(rootDir, 'track.ledger');
  for (const dir of [warrenHome, homeDir, xdgConfigHome, tmpDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(trackFile, '', 'utf8');

  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    WARREN_HOME: warrenHome,
    HOME: homeDir,
    XDG_CONFIG_HOME: xdgConfigHome,
    TMPDIR: tmpDir,
    [TRACK_FILE_ENV]: trackFile,
    ...(process.platform === 'win32' ? { USERPROFILE: homeDir } : {}),
    WARREN_BACKGROUND: '1',
    WARREN_RESTORE: '0',
    WARREN_E2E_SANDBOX_ROOT: rootDir,
  };

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    rmSync(rootDir, { recursive: true, force: true });
  };

  return {
    rootDir,
    warrenHome,
    homeDir,
    xdgConfigHome,
    tmpDir,
    trackFile,
    runtimeDir: path.join(warrenHome, 'runtime'),
    sockPath: path.join(warrenHome, 'runtime', 'envd.sock'),
    runtimeJsonPath: path.join(warrenHome, 'runtime', 'runtime.json'),
    coreDir: path.join(warrenHome, 'core'),
    env,
    cleanup,
  };
}

/** @param {number} pid */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
    return code !== 'ESRCH';
  }
}

/** @param {number} pid */
function isProcessGroupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') return isProcessAlive(pid);
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
    if (code === 'ESRCH') return isProcessAlive(pid);
    return true;
  }
}

/**
 * 向进程组（POSIX）与单进程发送信号：绝不因组长先行死亡而跳过对 `-pgid` 的信号投递！
 * @param {number} pid
 * @param {NodeJS.Signals} signal
 */
export function signalProcessGroup(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
      if (code !== 'ESRCH') {
        console.warn(`[e2e-harness] kill(-${pid}, ${signal}) failed: ${code || String(err)}`);
      }
    }
  }
  try {
    process.kill(pid, signal);
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
    if (code !== 'ESRCH') {
      console.warn(`[e2e-harness] kill(${pid}, ${signal}) failed: ${code || String(err)}`);
    }
  }
}

/**
 * 优雅终止进程组：`SIGTERM → 等待 graceMs (默认 2s) → SIGKILL`，POSIX 上无条件尝试 `-pgid`。
 * @param {import('node:child_process').ChildProcess | null | undefined} child
 * @param {number[]} [extraPids]
 * @param {number} [graceMs]
 */
export async function terminateProcessGroup(child, extraPids = [], graceMs = 2_000) {
  const pids = new Set(extraPids.filter((p) => Number.isInteger(p) && p > 0));
  if (child?.pid && child.pid > 0) pids.add(child.pid);

  for (const pid of pids) {
    signalProcessGroup(pid, 'SIGTERM');
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    const anyAlive = [...pids].some((pid) => isProcessGroupAlive(pid));
    if (!anyAlive) break;
    await new Promise((r) => setTimeout(r, 80));
  }

  for (const pid of pids) {
    signalProcessGroup(pid, 'SIGKILL');
  }

  const killDeadline = Date.now() + 2_000;
  while (Date.now() < killDeadline) {
    const anyAlive = [...pids].some((pid) => isProcessGroupAlive(pid));
    if (!anyAlive) break;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * 强制校验全部 PID（含进程组）均已 `kill(pid, 0) -> ESRCH`。
 * @param {Iterable<number>} pids
 * @param {string} label
 */
export function assertAllPidsDead(pids, label) {
  /** @type {number[]} */
  const alive = [];
  for (const pid of pids) {
    if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) alive.push(pid);
  }
  assert.deepEqual(alive, [], `${label} 退出后仍存在残留子进程 PID: ${alive.join(', ')}`);
}

/** @param {number} port */
export function isPortClosed(port) {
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

/** @param {string} targetPath */
function maxMtimeMs(targetPath) {
  if (!existsSync(targetPath)) return 0;
  const st = statSync(targetPath);
  if (!st.isDirectory()) return st.mtimeMs;
  let max = st.mtimeMs;
  for (const entry of readdirSync(targetPath, { withFileTypes: true })) {
    const child = path.join(targetPath, entry.name);
    const childMax = maxMtimeMs(child);
    if (childMax > max) max = childMax;
  }
  return max;
}

/**
 * @template T
 * @param {() => Promise<T> | T} fn
 * @param {(val: T) => boolean} predicate
 * @param {number} [timeoutMs]
 * @param {number} [intervalMs]
 * @returns {Promise<T>}
 */
export async function waitFor(fn, predicate, timeoutMs = 10_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return /** @type {T} */ (last);
}

/**
 * @param {string} filePath
 * @param {import('node:child_process').ChildProcess | undefined} child
 * @param {number} [timeoutMs]
 */
export async function waitForFile(filePath, child, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    if (child && (child.exitCode !== null || child.signalCode !== null)) return false;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

/** @returns {string} */
export function resolveElectronBinary() {
  if (process.versions.electron && existsSync(process.execPath)) {
    return process.execPath;
  }
  const pathTxt = path.join(REPO_ROOT, 'node_modules', 'electron', 'path.txt');
  if (existsSync(pathTxt)) {
    const rel = readFileSync(pathTxt, 'utf8').trim();
    const abs = path.join(REPO_ROOT, 'node_modules', 'electron', 'dist', rel);
    if (existsSync(abs)) return abs;
  }
  try {
    const bin = require('electron');
    if (typeof bin === 'string' && existsSync(bin)) return bin;
  } catch (err) {
    console.warn('[e2e-harness] require("electron") fallback:', err instanceof Error ? err.message : String(err));
  }
  const fallback = path.join(REPO_ROOT, 'node_modules', '.bin', 'electron');
  if (!existsSync(fallback)) {
    throw new Error('未找到本地 Electron 可执行文件，请先运行 npm install / npm ci');
  }
  return fallback;
}

/**
 * @param {string} entryPath
 * @param {string} configFile
 * @param {boolean} isMain
 */
async function buildNodeTarget(entryPath, configFile, isMain) {
  const { build } = await import('vite');
  const outDir = path.join(REPO_ROOT, '.vite', 'build');
  const fileName = `${path.basename(entryPath, path.extname(entryPath))}.cjs`;
  const externals = isMain
    ? ['electron', 'electron/common', 'electron/main', ...builtinModules.flatMap((m) => [m, `node:${m}`])]
    : ['electron', 'electron/common', 'electron/renderer', ...builtinModules.flatMap((m) => [m, `node:${m}`])];
  await build({
    configFile: path.join(REPO_ROOT, configFile),
    logLevel: 'warn',
    ...(isMain
      ? {
          resolve: {
            conditions: ['node'],
            mainFields: ['module', 'jsnext:main', 'jsnext'],
          },
          define: {
            MAIN_WINDOW_VITE_DEV_SERVER_URL: 'undefined',
            MAIN_WINDOW_VITE_NAME: JSON.stringify('main_window'),
          },
        }
      : {}),
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry: path.join(REPO_ROOT, entryPath),
        formats: ['cjs'],
        fileName: () => fileName,
      },
      rollupOptions: {
        external: externals,
      },
    },
  });
}

/**
 * 检查 `.vite/` 构建产物（含 `vite.*.config.mjs`）及官方离线插件新鲜度；缺失或陈旧时自动重编。
 * @param {{ logger?: (msg: string) => void }} [options]
 */
export async function ensureFreshBuildArtifacts(options = {}) {
  const log = options.logger ?? ((msg) => console.log(`[e2e-preflight] ${msg}`));
  const sharedMtime = maxMtimeMs(path.join(REPO_ROOT, 'src', 'shared'));
  const mainCfgMtime = maxMtimeMs(path.join(REPO_ROOT, 'vite.main.config.mjs'));
  const preloadCfgMtime = maxMtimeMs(path.join(REPO_ROOT, 'vite.preload.config.mjs'));
  const rendererCfgMtime = maxMtimeMs(path.join(REPO_ROOT, 'vite.renderer.config.mjs'));

  const mainSrcMtime = Math.max(sharedMtime, mainCfgMtime, maxMtimeMs(path.join(REPO_ROOT, 'src', 'main')));
  const preloadSrcMtime = Math.max(sharedMtime, preloadCfgMtime, maxMtimeMs(path.join(REPO_ROOT, 'src', 'preload')));
  const rendererSrcMtime = Math.max(sharedMtime, rendererCfgMtime, maxMtimeMs(path.join(REPO_ROOT, 'src', 'renderer')));

  const mainOut = path.join(REPO_ROOT, '.vite', 'build', 'main.cjs');
  const preloadOuts = ['preload.cjs', 'page-preload.cjs', 'splitter-preload.cjs'].map((f) =>
    path.join(REPO_ROOT, '.vite', 'build', f),
  );
  const rendererOut = path.join(REPO_ROOT, '.vite', 'renderer', 'main_window', 'index.html');

  const rebuilt = [];
  if (!existsSync(mainOut) || statSync(mainOut).mtimeMs < mainSrcMtime) {
    log('主进程产物缺失或陈旧，正在重编 .vite/build/main.cjs ...');
    await buildNodeTarget('src/main/main.ts', 'vite.main.config.mjs', true);
    rebuilt.push('main');
  }

  const preloadStale = preloadOuts.some((out) => !existsSync(out) || statSync(out).mtimeMs < preloadSrcMtime);
  if (preloadStale) {
    log('preload 产物缺失或陈旧，正在重编 preload.cjs / page-preload.cjs / splitter-preload.cjs ...');
    for (const entry of ['src/preload/preload.ts', 'src/preload/page-preload.ts', 'src/preload/splitter-preload.ts']) {
      await buildNodeTarget(entry, 'vite.preload.config.mjs', false);
    }
    rebuilt.push('preload');
  }

  if (!existsSync(rendererOut) || statSync(rendererOut).mtimeMs < rendererSrcMtime) {
    log('渲染层产物缺失或陈旧，正在重编 .vite/renderer/main_window ...');
    const { build } = await import('vite');
    await build({ configFile: path.join(REPO_ROOT, 'vite.renderer.config.mjs'), logLevel: 'warn' });
    rebuilt.push('renderer');
  }

  try {
    await execFileAsync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'pack-official-plugins.mjs'), '--check'], {
      cwd: REPO_ROOT,
      timeout: 30_000,
    });
  } catch {
    log('官方离线插件产物缺失或漂移，正在执行 pack:official-plugins ...');
    await execFileAsync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'pack-official-plugins.mjs')], {
      cwd: REPO_ROOT,
      timeout: 60_000,
    });
    await execFileAsync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'pack-official-plugins.mjs'), '--check'], {
      cwd: REPO_ROOT,
      timeout: 30_000,
    });
    rebuilt.push('official-plugins');
  }

  if (rebuilt.length === 0) {
    log('所有构建产物与官方离线插件均为最新。');
  } else {
    log(`已完成刷新：${rebuilt.join(', ')}`);
  }
  return rebuilt;
}

/**
 * 调用 CLI 并返回退出码与输出（Electron 主进程内自动加 `ELECTRON_RUN_AS_NODE=1`）。
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {{ cwd?: string; cliPath?: string; timeoutMs?: number; input?: string }} [opts]
 */
export async function runCli(args, env, opts = {}) {
  const cliPath = opts.cliPath ?? CLI_ENTRY;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`CLI 超时 (${opts.timeoutMs ?? 25_000}ms): warren ${args.join(' ')}`));
    }, opts.timeoutMs ?? 25_000);
    timer.unref();
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (opts.input !== undefined) {
      child.stdin.write(opts.input);
    }
    child.stdin.end();
  });
}

/**
 * @param {string} stdout
 * @returns {Record<string, unknown> | null}
 */
export function parseE2eReport(stdout) {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    const idx = line.indexOf(REPORT_PREFIX);
    if (idx >= 0) {
      try {
        return JSON.parse(line.slice(idx + REPORT_PREFIX.length));
      } catch (err) {
        console.warn('[e2e-harness] 解析报告 JSON 失败:', err instanceof Error ? err.message : String(err));
        return null;
      }
    }
  }
  return null;
}

/**
 * 向上下文输出标准化单条 E2E 报告行。
 * @param {Record<string, unknown>} report
 */
export function emitE2eReport(report) {
  process.stdout.write(`${REPORT_PREFIX}${JSON.stringify(report)}\n`);
}

/**
 * 以独立进程组运行单条 Electron E2E 脚本，等待 `'close'`（带 `'exit'` 后 drain 兜底），
 * 并在 `finally` 中汇总账本文件 + `REPORT_PREFIX` 全量 PID/端口无条件收割与校验。
 * @param {{ name: string; scriptPath: string; budgetMs: number; electronBin: string }} suite
 */
export async function runElectronSuiteProcess(suite) {
  const sandbox = createE2eSandbox(`w-${suite.name.slice(0, 6)}-`);
  const startedAt = Date.now();
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let child;
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let exitCode = 1;
  /** @type {number[]} */
  const trackedPids = [];

  try {
    child = spawn(suite.electronBin, [suite.scriptPath, '--use-mock-keychain'], {
      cwd: REPO_ROOT,
      detached: process.platform !== 'win32',
      env: sandbox.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.pid) {
      trackedPids.push(child.pid);
      registerTrackedPid(child.pid);
    }
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    exitCode = await new Promise((resolve) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let drainTimer;
      const finish = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(outerTimer);
        if (drainTimer) clearTimeout(drainTimer);
        resolve(code);
      };
      const outerTimer = setTimeout(() => {
        timedOut = true;
        finish(124);
      }, suite.budgetMs + 5_000);
      outerTimer.unref();

      child?.once('close', (code, signal) => {
        finish(code !== null ? code : signal ? 128 : 1);
      });
      child?.once('exit', (code, signal) => {
        const finalCode = code !== null ? code : signal ? 128 : 1;
        // 兜底：若 grandchild 继承了 stdio 导致 close 延迟，exit 后最多等 1.5s drain 尾块
        drainTimer = setTimeout(() => finish(finalCode), 1_500);
        drainTimer.unref();
      });
    });
  } finally {
    const ledger = readTrackLedger(sandbox.trackFile);
    const report = parseE2eReport(stdout);
    const reportPids = Array.isArray(report?.spawnedPids)
      ? report.spawnedPids.filter((p) => typeof p === 'number' && Number.isInteger(p))
      : [];
    const reportPorts = Array.isArray(report?.ports)
      ? report.ports.filter((p) => typeof p === 'number' && Number.isInteger(p) && p > 0)
      : [];
    const allPids = new Set([...trackedPids, ...ledger.pids, ...reportPids]);
    const allPorts = new Set([...ledger.ports, ...reportPorts]);

    await terminateProcessGroup(child, [...allPids], 2_000);
    assertAllPidsDead(allPids, suite.name);
    for (const port of allPorts) {
      assert.equal(await isPortClosed(port), true, `${suite.name} 退出后临时端口 ${port} 未关闭`);
    }
    sandbox.cleanup();
    assert.equal(existsSync(sandbox.rootDir), false, `${suite.name} 退出后沙箱目录未清理`);
  }

  const report = parseE2eReport(stdout);
  return {
    name: suite.name,
    ok: !timedOut && exitCode === 0 && report?.ok === true,
    exitCode,
    timedOut,
    elapsedMs: Date.now() - startedAt,
    report,
    stdoutTail: stdout.slice(-1500),
    stderrTail: stderr.slice(-2000),
  };
}

/** @param {string} filePath */
export function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}
