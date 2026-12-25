/**
 * 进程表只读采集工具（零 `electron` 导入，供 `lifecycle.ts` 与 `memory-monitor.ts` 复用）。
 *
 * 使用 `/bin/ps -ax -o pid=,ppid=,uid=,rss=` 以覆盖 macOS GUI 环境下脱离控制终端、
 * `PPID=1` 的后台守护进程（如 Whistle `w2` 实例）。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PS_TIMEOUT_MS = 2_000;
const PS_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

export interface PsProcessEntry {
  pid: number;
  ppid: number;
  uid: number;
  rssKb: number;
}

/** 解析 `ps -ax -o pid=,ppid=,uid=,rss=` 输出为结构化行。 */
export function parsePsOutput(stdout: string): PsProcessEntry[] {
  const rows: PsProcessEntry[] = [];
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const pid = Number.parseInt(parts[0]!, 10);
    const ppid = Number.parseInt(parts[1]!, 10);
    const uid = Number.parseInt(parts[2]!, 10);
    const rssKb = Number.parseInt(parts[3]!, 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!Number.isInteger(ppid) || ppid < 0) continue;
    if (!Number.isInteger(uid) || uid < 0) continue;
    if (!Number.isFinite(rssKb) || rssKb < 0) continue;
    rows.push({ pid, ppid, uid, rssKb });
  }
  return rows;
}

/** 读取当前系统进程表（macOS / Linux 均使用 `-ax -o pid=,ppid=,uid=,rss=`）。 */
export async function readProcessTable(): Promise<PsProcessEntry[]> {
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-ax', '-o', 'pid=,ppid=,uid=,rss='], {
      timeout: PS_TIMEOUT_MS,
      maxBuffer: PS_MAX_BUFFER_BYTES,
    });
    return parsePsOutput(String(stdout));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      const { stdout } = await execFileAsync('ps', ['-ax', '-o', 'pid=,ppid=,uid=,rss='], {
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER_BYTES,
      });
      return parsePsOutput(String(stdout));
    }
    throw error;
  }
}

/** 收集指定 `rootPid` 在当前 `uid` 下的全部后代进程 PID（不含 `rootPid` 自身，防环去重）。 */
export function collectDescendantPids(
  rootPid: number,
  table: readonly PsProcessEntry[],
  expectedUid?: number,
): number[] {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  const childrenByPpid = new Map<number, PsProcessEntry[]>();
  for (const row of table) {
    if (expectedUid !== undefined && row.uid !== expectedUid) continue;
    let list = childrenByPpid.get(row.ppid);
    if (!list) {
      list = [];
      childrenByPpid.set(row.ppid, list);
    }
    list.push(row);
  }
  const visited = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  const descendants: number[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByPpid.get(current);
    if (!children) continue;
    for (const child of children) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      descendants.push(child.pid);
      queue.push(child.pid);
    }
  }
  return descendants;
}

/** 核验并去重插件上报的外部守护进程 PID（严禁 `pid <= 1`、自身进程或他属 UID）。 */
export function filterOwnedExternalPids(
  rawPids: readonly unknown[],
  table: readonly PsProcessEntry[],
  currentUid: number | undefined,
  selfPid: number = process.pid,
): { accepted: number[]; rejected: unknown[] } {
  const byPid = new Map<number, PsProcessEntry>();
  for (const row of table) byPid.set(row.pid, row);
  const seen = new Set<number>();
  const accepted: number[] = [];
  const rejected: unknown[] = [];
  for (const value of rawPids) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 1 || value === selfPid) {
      rejected.push(value);
      continue;
    }
    const pid = value;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const entry = byPid.get(pid);
    if (!entry) {
      rejected.push(pid);
      continue;
    }
    if (currentUid !== undefined && entry.uid !== currentUid) {
      rejected.push(pid);
      continue;
    }
    accepted.push(pid);
  }
  return { accepted, rejected };
}
