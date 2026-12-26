/**
 * Whistle 预锁 PID 树与 <=1200ms 并发 SIGKILL Watchdog（W-03）。
 *
 * 在调用 `w2 stop` 之前预读 `.startingAppData` + KV 账本 PID + `/bin/ps` 命令行核验，
 * 避免 `starting#stop()` 先删 `.startingAppData` 导致强杀失明或 PID 复用误杀无关进程。
 */
import { execFile } from 'node:child_process';
import { ignoreExpectedCleanupError } from './expected-error.mjs';
import { readStartingRecord } from './lan-guard.mjs';
import { sleep } from './shared.mjs';

export const WATCHDOG_TOTAL_BUDGET_MS = 1200;
const WATCHDOG_STOP_TIMEOUT_MS = 400;
const WATCHDOG_TERM_WAIT_MS = 220;

/** @returns {Promise<Array<{ pid: number, ppid: number, command: string }>>} */
function listOsProcesses(timeoutMs = 250) {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-axo', 'pid=,ppid=,command='], { timeout: Math.max(50, timeoutMs) }, (err, stdout) => {
      if (err || !stdout) {
        resolve([]);
        return;
      }
      const rows = [];
      for (const rawLine of stdout.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
        if (!match) continue;
        rows.push({
          pid: Number(match[1]),
          ppid: Number(match[2]),
          command: match[3],
        });
      }
      resolve(rows);
    });
  });
}

function hasExactStorageToken(cmd, storage) {
  if (!storage) return false;
  if (cmd.includes(`#${storage}#`) || cmd.includes(`%23${storage}%23`)) return true;
  if (cmd.includes(`"storage":"${storage}"`) || cmd.includes(`"storage": "${storage}"`)) return true;
  const encodedStorage = encodeURIComponent(storage);
  if (
    cmd.includes(`%22storage%22%3A%22${encodedStorage}%22`) ||
    cmd.includes(`%22storage%22%3A%20%22${encodedStorage}%22`)
  ) {
    return true;
  }
  const escaped = storage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)(?:-S|--storage)(?:=|\\s+)${escaped}(?:\\s|$)`).test(cmd);
}

function hasExactPortToken(cmd, port) {
  if (!Number.isInteger(port) || port <= 0) return false;
  const n = Number(port);
  if (new RegExp(`(?:-p|--port)(?:=|\\s+)${n}(?:\\s|$)`).test(cmd)) return true;
  if (cmd.includes(`"port":${n}`) || cmd.includes(`"port": ${n}`) || cmd.includes(`"port":"${n}"`)) return true;
  if (cmd.includes(`%22port%22%3A${n}`) || cmd.includes(`%22port%22%3A%22${n}%22`)) return true;
  return false;
}

function isPforkOrphanForInstance(command, instance) {
  const cmd = String(command || '');
  if (!/pfork(?:\/|\\)lib(?:\/|\\)main/i.test(cmd)) return false;
  if (instance?.storage) {
    return hasExactStorageToken(cmd, instance.storage);
  }
  return Boolean(instance?.port && hasExactPortToken(cmd, instance.port));
}

export function isWhistleProcessCommand(command, instance) {
  const cmd = String(command || '');
  if (!cmd) return false;
  const looksWhistle = /(?:whistle|starting|bootstrap\.js|pfork)/i.test(cmd);
  if (instance?.storage) {
    if (hasExactStorageToken(cmd, instance.storage)) return true;
    return looksWhistle && Boolean(instance.port && hasExactPortToken(cmd, instance.port));
  }
  if (instance?.port && hasExactPortToken(cmd, instance.port)) {
    return true;
  }
  return looksWhistle;
}

function collectDescendantPids(rootPid, processRows) {
  const collected = new Set();
  if (!Number.isInteger(rootPid) || rootPid <= 1) return collected;
  collected.add(rootPid);
  const childrenMap = new Map();
  for (const row of processRows) {
    const list = childrenMap.get(row.ppid) ?? [];
    list.push(row.pid);
    childrenMap.set(row.ppid, list);
  }
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift();
    const children = childrenMap.get(current) ?? [];
    for (const child of children) {
      if (!collected.has(child)) {
        collected.add(child);
        queue.push(child);
      }
    }
  }
  return collected;
}

function addPidTree(targetSet, rootPid, rows) {
  for (const pid of collectDescendantPids(rootPid, rows)) {
    if (pid !== process.pid && pid > 1) targetSet.add(pid);
  }
}

export async function prelockTargetPids(instance, whistleRootDir, options = {}) {
  const verifyCommand = options.verifyCommand ?? true;
  const rows = await listOsProcesses(options.psTimeoutMs ?? 250);
  const byPid = new Map(rows.map((r) => [r.pid, r]));

  const candidateRoots = new Set();
  if (Number.isInteger(instance?.pid) && instance.pid > 1) {
    candidateRoots.add(instance.pid);
  }
  const rec = readStartingRecord(whistleRootDir, instance?.storage, instance?.port);
  if (Number.isInteger(rec?.pid) && rec.pid > 1) {
    candidateRoots.add(rec.pid);
  }

  const locked = new Set();
  for (const rootPid of candidateRoots) {
    if (rootPid === process.pid) continue;
    const row = byPid.get(rootPid);
    if (!row) continue;
    if (verifyCommand && !isWhistleProcessCommand(row.command, instance)) continue;
    addPidTree(locked, rootPid, rows);
  }
  // 即使 .startingAppData 已被删或 Whistle 父进程已先退出（PPID=1），仍直扫并锁定匹配实例的 pfork/starting 进程
  for (const row of rows) {
    if (row.pid === process.pid || row.pid <= 1) continue;
    if (isPforkOrphanForInstance(row.command, instance)) {
      addPidTree(locked, row.pid, rows);
      continue;
    }
    if (
      instance?.storage &&
      /(?:starting(?:\/|\\)lib(?:\/|\\)bootstrap\.js|whistle(?:\/|\\)index\.js)/i.test(row.command) &&
      hasExactStorageToken(row.command, instance.storage)
    ) {
      addPidTree(locked, row.pid, rows);
    }
  }
  return [...locked];
}

export async function hasLivePrelockedPid(instance, whistleRootDir, options = {}) {
  const pids = await prelockTargetPids(instance, whistleRootDir, options);
  return pids.some((pid) => isPidAlive(pid));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    ignoreExpectedCleanupError(err, 'esrch', { context: 'whistle:isPidAlive' });
    return false;
  }
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch (err) {
    ignoreExpectedCleanupError(err, 'esrch', { context: `whistle:kill:${signal}` });
    return false;
  }
}

function alivePidsOf(pids) {
  return pids.filter((pid) => isPidAlive(pid));
}

async function waitForPidsExit(pids, maxWaitMs) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const remaining = alivePidsOf(pids);
    if (remaining.length === 0) return [];
    await sleep(Math.min(25, Math.max(5, deadline - Date.now())));
  }
  return alivePidsOf(pids);
}

/**
 * 执行预锁 PID 树 + `w2 stop` + `SIGTERM` + `SIGKILL` 分阶段关停。
 * 全程严格受 `totalBudgetMs`（默认 `1200ms`）约束，绝不使用 `SIGALRM`。
 *
 * @param {{
 *   instance: { storage: string, port: number, pid?: number },
 *   whistleRootDir: string,
 *   runStop?: (budgetMs: number) => Promise<{ error?: unknown, output?: string } | void>,
 *   probeAlive?: () => Promise<boolean>,
 *   totalBudgetMs?: number,
 *   stopTimeoutMs?: number,
 *   termWaitMs?: number,
 *   verifyCommand?: boolean,
 *   prelockedPids?: number[],
 * }} options
 */
export async function stopInstanceWithWatchdog({
  instance,
  whistleRootDir,
  runStop,
  probeAlive,
  totalBudgetMs = WATCHDOG_TOTAL_BUDGET_MS,
  stopTimeoutMs = WATCHDOG_STOP_TIMEOUT_MS,
  termWaitMs = WATCHDOG_TERM_WAIT_MS,
  verifyCommand = true,
  prelockedPids = undefined,
}) {
  const startedAt = Date.now();
  const deadline = startedAt + totalBudgetMs;

  // 1) 在调 w2 stop 之前预锁目标 PID 与子进程树
  const psBudget = Math.max(50, Math.min(250, deadline - Date.now() - 100));
  const useExplicitPrelocked = Array.isArray(prelockedPids) && prelockedPids.length > 0;
  const targetPidSet = new Set(
    useExplicitPrelocked
      ? prelockedPids.filter((p) => Number.isInteger(p) && p > 1 && p !== process.pid)
      : await prelockTargetPids(instance, whistleRootDir, { verifyCommand, psTimeoutMs: psBudget }),
  );

  // 2) 尝试优雅 w2 stop（上限 stopTimeoutMs）
  const stopBudget = Math.max(40, Math.min(stopTimeoutMs, deadline - Date.now()));
  let stopOutput = '';
  if (typeof runStop === 'function') {
    const res = await Promise.race([
      Promise.resolve()
        .then(() => runStop(stopBudget))
        .catch((err) => ({ error: err, output: String(err?.message || err) })),
      sleep(stopBudget).then(() => ({ error: new Error('w2 stop timed out'), output: 'timeout' })),
    ]);
    stopOutput = String(res?.output || '');
  }

  // 2.5) 增量复扫：封死 prelock → w2 stop 窗口期内异步派生 pfork/lib/main 成为 PPID=1 孤儿
  if (!useExplicitPrelocked && deadline - Date.now() > 140) {
    const rescanBudget = Math.min(80, Math.max(30, deadline - Date.now() - 120));
    const rescanned = await prelockTargetPids(instance, whistleRootDir, { verifyCommand, psTimeoutMs: rescanBudget });
    for (const pid of rescanned) {
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) targetPidSet.add(pid);
    }
  }
  const targetPids = [...targetPidSet];

  const boundedProbe = async (maxWaitMs) => {
    if (typeof probeAlive !== 'function' || maxWaitMs <= 15) return false;
    return Promise.race([
      Promise.resolve()
        .then(() => probeAlive())
        .then(Boolean)
        .catch((err) => {
          console.warn('[whistle:watchdog] probeAlive failed:', err instanceof Error ? err.message : String(err));
          return false;
        }),
      sleep(maxWaitMs).then(() => false),
    ]);
  };

  // 3) 校验端口与预锁 PID 是否均已退出
  const checkAlive = async () => {
    const pidsStill = alivePidsOf(targetPids);
    const probeBudget = Math.min(120, Math.max(0, deadline - Date.now() - 250));
    const portAlive = probeBudget > 20 ? await boundedProbe(probeBudget) : false;
    return { pidsStill, portAlive };
  };

  let state = await checkAlive();
  if (state.pidsStill.length === 0 && !state.portAlive) {
    return {
      stopped: true,
      escalatedToTerm: false,
      escalatedToKill: false,
      remainingPids: [],
      elapsedMs: Date.now() - startedAt,
      output: stopOutput,
    };
  }

  // 4) 发送 SIGTERM 并短等 termWaitMs
  let escalatedToTerm = false;
  if (state.pidsStill.length > 0) {
    escalatedToTerm = true;
    for (const pid of [...state.pidsStill].reverse()) {
      signalPid(pid, 'SIGTERM');
    }
    const waitTerm = Math.max(0, Math.min(termWaitMs, deadline - Date.now() - 120));
    if (waitTerm > 0) {
      await waitForPidsExit(state.pidsStill, waitTerm);
    }
  }

  // 5) 仍存活则升级 SIGKILL 并轮询确认 ESRCH
  let escalatedToKill = false;
  let remaining = alivePidsOf(targetPids);
  if (remaining.length > 0) {
    escalatedToKill = true;
    for (const pid of [...remaining].reverse()) {
      signalPid(pid, 'SIGKILL');
    }
    const remainingBudget = Math.max(20, deadline - Date.now() - 20);
    remaining = await waitForPidsExit(remaining, remainingBudget);
    // 兜底再发一次 SIGKILL
    if (remaining.length > 0) {
      for (const pid of [...remaining].reverse()) {
        signalPid(pid, 'SIGKILL');
      }
      remaining = await waitForPidsExit(remaining, Math.max(15, deadline - Date.now()));
    }
  }

  const finalBudget = deadline - Date.now();
  const finalPortAlive = finalBudget > 60 ? await boundedProbe(Math.min(100, finalBudget - 15)) : false;
  return {
    stopped: remaining.length === 0 && !finalPortAlive,
    escalatedToTerm,
    escalatedToKill,
    remainingPids: remaining,
    elapsedMs: Date.now() - startedAt,
    output: stopOutput,
  };
}
