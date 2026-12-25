import type { Session, WebContents } from 'electron';
import type { DatabaseSync } from 'node:sqlite';
import { ignoreExpectedCleanupError } from '../shared/expected-error.ts';
import type {
  ConsoleEntry,
  NetworkEntry,
  TelemetryCursorPage,
  TelemetryEnvStats,
  TelemetryHealthState,
} from '../shared/types/browser.ts';
import { TelemetryEventCollector } from './telemetry-attach.ts';
import {
  clampQueryLimit,
  consoleByteLen,
  extractErrorCode,
  formatEnvStats,
  networkByteLen,
  pruneEnvInTx,
  pruneTabOverflowInTx,
  readEnvStatsRow,
  rebuildEnvStatsRow,
  reclaimStorageBestEffort,
  redactInlineCredentials,
  shortSource,
  toConsoleEntry,
  toNetworkEntry,
  truncateUtf8,
} from './telemetry-budget.ts';
import {
  FLUSH_BATCH_SIZE,
  FLUSH_INTERVAL_MS,
  HOURLY_SWEEP_INTERVAL_MS,
  MAX_FIELD_BYTES,
  MAX_META_FIELD_BYTES,
  MAX_PENDING_QUEUE_HARD_CAP,
  PRUNE_EVERY,
  RETENTION_MS,
  SWEEP_MAX_ENVS_PER_RUN,
  TELEMETRY_LIMITS,
  VACUUM_DELETE_THRESHOLD,
  prepareTelemetryStatements,
  type NavigationErrorRecord,
  type PendingConsoleRow,
  type PendingNetworkRow,
  type PreparedStatements,
  type TelemetryOptions,
} from './telemetry-schema.ts';

export { TELEMETRY_LIMITS };
export type { ConsoleEntry, NetworkEntry, NavigationErrorRecord, TelemetryOptions };

interface EnvBatchDelta {
  rows: number;
  bytes: number;
  minAt: string;
}

/**
 * 每个标签的 console 与 network 摘要，读取时按 Environment 聚合，
 * 并受单环境 `6,000 行 / 16 MiB / 7 天` 总预算与写故障熔断器保护。
 *
 * 用 Electron 原生 `session.webRequest`（`onBeforeRequest` / `onCompleted` / `onErrorOccurred`）
 * 与 `webContents` 事件，**绝不开启 CDP `Runtime.enable` / `Network.enable`**，保持零检测面。
 */
export class Telemetry {
  #db: DatabaseSync;
  #now: () => number;
  #autoBackgroundSweep: boolean;
  #collector: TelemetryEventCollector;
  #consoleCounts = new Map<string, number>();
  #networkCounts = new Map<string, number>();
  /** 环境遥测代际（clear / clearEnvTelemetry / forgetEnv 递增，防旧缓冲复活）。 */
  #envGen = new Map<string, number>();
  #pendingConsole: PendingConsoleRow[] = [];
  #pendingNetwork: PendingNetworkRow[] = [];
  #flushTimer?: ReturnType<typeof setTimeout>;
  #sweepTimer?: ReturnType<typeof setInterval>;
  #disposed = false;
  #droppedWrites = 0;
  #pruneFailures = 0;
  #lastErrorCode?: string;
  #circuitOpen = false;
  #retryable = true;
  /** 物理 DELETE 失败（如 SQLITE_READONLY）时的内存墓碑集合：读取隐身，恢复可写时优先清理。 */
  #pendingPurgeEnvs = new Set<string>();
  #stmts?: PreparedStatements;
  #writes = 0;
  #writeMs = 0;

  constructor(db: DatabaseSync, options?: TelemetryOptions) {
    this.#db = db;
    this.#now = options?.now ?? Date.now;
    this.#autoBackgroundSweep = options?.autoBackgroundSweep ?? true;
    this.#collector = new TelemetryEventCollector({
      now: this.#now,
      onConsole: (envId, entry) => this.#writeConsole(envId, entry),
      onNetwork: (envId, entry) => this.#writeNetwork(envId, entry),
    });
    if (this.#autoBackgroundSweep) {
      this.#startSweepTimer();
    }
  }

  #prepared(): PreparedStatements {
    if (!this.#stmts) {
      this.#stmts = prepareTelemetryStatements(this.#db);
    }
    return this.#stmts;
  }

  get writeStats(): { writes: number; ms: number } {
    return { writes: this.#writes, ms: Math.round(this.#writeMs * 100) / 100 };
  }

  health(): TelemetryHealthState {
    return {
      droppedWrites: this.#droppedWrites,
      pruneFailures: this.#pruneFailures,
      ...(this.#lastErrorCode ? { lastErrorCode: this.#lastErrorCode } : {}),
      circuitOpen: this.#circuitOpen,
      retryable: this.#retryable,
    };
  }

  /** 手动探测 SQLite 是否恢复可写；先物理清理待删墓碑环境，探针与清理均成功后闭合熔断器。 */
  retryWrites(): TelemetryHealthState {
    try {
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        this.#db
          .prepare(
            `INSERT INTO telemetry_env_stats (env_id, row_count, total_bytes)
             VALUES (?, 0, 0) ON CONFLICT(env_id) DO NOTHING`,
          )
          .run('__warren_telemetry_probe__');
        this.#db.exec('ROLLBACK');
      } catch (innerError) {
        try {
          this.#db.exec('ROLLBACK');
        } catch (rollbackError) {
          // 事务可能已由 SQLite 自动回滚
          ignoreExpectedCleanupError(rollbackError, 'sqlite-no-active-tx', {
            context: 'telemetry.retryWrites.rollback',
          });
        }
        throw innerError;
      }

      if (this.#pendingPurgeEnvs.size > 0) {
        const pendingIds = [...this.#pendingPurgeEnvs];
        const stmts = this.#prepared();
        let deletedCount = 0;
        this.#safeTx(() => {
          for (const envId of pendingIds) {
            const c = stmts.deleteEnvConsole.run(envId);
            const n = stmts.deleteEnvNetwork.run(envId);
            stmts.deleteEnvStats.run(envId);
            deletedCount += Number(c.changes ?? 0) + Number(n.changes ?? 0);
          }
        });
        for (const envId of pendingIds) {
          this.#pendingPurgeEnvs.delete(envId);
        }
        if (deletedCount >= VACUUM_DELETE_THRESHOLD) reclaimStorageBestEffort(this.#db);
      }

      this.#circuitOpen = false;
      this.#lastErrorCode = undefined;
      this.#retryable = true;
      this.#stmts = undefined;
    } catch (error) {
      this.#tripCircuit(error, this.#pendingPurgeEnvs.size > 0);
    }
    return this.health();
  }

  /** 对长期静默但已超过 7 天保留期的环境执行一次分批过期清扫。 */
  sweepExpired(): number {
    if (this.#disposed || this.#circuitOpen) return 0;
    try {
      const stmts = this.#prepared();
      const nowMs = this.#now();
      const nowIso = new Date(nowMs).toISOString();
      const cutoffIso = new Date(nowMs - RETENTION_MS).toISOString();
      const expiredEnvs = stmts.selectExpiredStatsEnvs.all(cutoffIso, SWEEP_MAX_ENVS_PER_RUN) as Array<{
        env_id: string;
      }>;
      let totalDeleted = 0;
      for (const item of expiredEnvs) {
        const envId = String(item.env_id);
        this.#safeTx(() => {
          totalDeleted += pruneEnvInTx(this.#db, stmts, envId, nowMs, nowIso);
        });
      }
      if (totalDeleted >= VACUUM_DELETE_THRESHOLD) reclaimStorageBestEffort(this.#db);
      return totalDeleted;
    } catch (error) {
      this.#tripCircuit(error, true);
      return 0;
    }
  }

  /** 将缓冲队列中的遥测记录批量刷入同一 SQLite 事务并同步执行三档预算裁剪。 */
  flush(): void {
    if (this.#flushTimer) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    if (this.#pendingConsole.length === 0 && this.#pendingNetwork.length === 0) return;
    const rawConsoleBatch = this.#pendingConsole;
    const rawNetworkBatch = this.#pendingNetwork;
    this.#pendingConsole = [];
    this.#pendingNetwork = [];

    const consoleBatch = rawConsoleBatch.filter((row) => row.gen === this.#envGenOf(row.envId));
    const networkBatch = rawNetworkBatch.filter((row) => row.gen === this.#envGenOf(row.envId));
    if (consoleBatch.length === 0 && networkBatch.length === 0) return;

    if (this.#circuitOpen) {
      this.#droppedWrites += consoleBatch.length + networkBatch.length;
      return;
    }

    let totalDeleted = 0;
    let inPrunePhase = false;

    try {
      const stmts = this.#prepared();
      const nowMs = this.#now();
      const nowIso = new Date(nowMs).toISOString();

      this.#timed(() => {
        this.#safeTx(() => {
          const { consolePruneTabs, networkPruneTabs, touchedEnvs } = this.#insertBatchInTx(
            stmts,
            consoleBatch,
            networkBatch,
          );

          inPrunePhase = true;
          const tabPruneTouched = new Set<string>();
          for (const tabId of consolePruneTabs) {
            totalDeleted += pruneTabOverflowInTx(this.#db, stmts, 'console_entries', tabId, nowIso, tabPruneTouched);
          }
          for (const tabId of networkPruneTabs) {
            totalDeleted += pruneTabOverflowInTx(this.#db, stmts, 'network_entries', tabId, nowIso, tabPruneTouched);
          }
          for (const envId of tabPruneTouched) touchedEnvs.add(envId);

          for (const envId of touchedEnvs) {
            totalDeleted += pruneEnvInTx(this.#db, stmts, envId, nowMs, nowIso);
          }
        });
      });

      if (totalDeleted >= VACUUM_DELETE_THRESHOLD) {
        reclaimStorageBestEffort(this.#db);
      }
    } catch (error) {
      this.#droppedWrites += consoleBatch.length + networkBatch.length;
      this.#tripCircuit(error, inPrunePhase);
    }
  }

  consoleEntries(envId: string): ConsoleEntry[] {
    if (this.#pendingPurgeEnvs.has(envId)) return [];
    this.flush();
    try {
      const rows = this.#prepared().selectConsole.all(envId, TELEMETRY_LIMITS.perQueryLimit) as Array<
        Record<string, unknown>
      >;
      return rows.map(toConsoleEntry).reverse();
    } catch (error) {
      this.#tripCircuit(error, false);
      return [];
    }
  }

  networkEntries(envId: string): NetworkEntry[] {
    if (this.#pendingPurgeEnvs.has(envId)) return [];
    this.flush();
    try {
      const rows = this.#prepared().selectNetwork.all(envId, TELEMETRY_LIMITS.perQueryLimit) as Array<
        Record<string, unknown>
      >;
      return rows.map(toNetworkEntry).reverse();
    } catch (error) {
      this.#tripCircuit(error, false);
      return [];
    }
  }

  /** 按自增游标增量读取某环境在 `afterId` 之后的网络请求（彻底规避 300 条上限 slice 错位）。 */
  networkEntriesSince(envId: string, afterId: number, limit = TELEMETRY_LIMITS.perQueryLimit): NetworkEntry[] {
    if (this.#pendingPurgeEnvs.has(envId)) return [];
    this.flush();
    try {
      const rows = this.#prepared().selectNetworkSince.all(envId, afterId, limit) as Array<Record<string, unknown>>;
      return rows.map(toNetworkEntry);
    } catch (error) {
      this.#tripCircuit(error, false);
      return [];
    }
  }

  /** 带 `historyTruncated` 游标裁决与环境总预算摘要的 Console 分页查询。 */
  consolePage(envId: string, options?: { sinceId?: number; limit?: number }): TelemetryCursorPage<ConsoleEntry> {
    if (this.#pendingPurgeEnvs.has(envId)) {
      return { entries: [], historyTruncated: false, stats: formatEnvStats(envId, null, this.health()) };
    }
    this.flush();
    const limit = clampQueryLimit(options?.limit);
    const hasSince = options?.sinceId !== undefined && Number.isFinite(options.sinceId);
    const sinceId = hasSince ? Math.max(0, Math.floor(options.sinceId!)) : 0;
    try {
      const stmts = this.#prepared();
      const rows = (
        hasSince ? stmts.selectConsoleSince.all(envId, sinceId, limit) : stmts.selectConsole.all(envId, limit)
      ) as Array<Record<string, unknown>>;
      const entries = hasSince ? rows.map(toConsoleEntry) : rows.map(toConsoleEntry).reverse();
      const statsRow = readEnvStatsRow(stmts, envId);
      const historyTruncated = hasSince && (statsRow?.pruned_console_up_to_id ?? 0) > sinceId;
      return { entries, historyTruncated, stats: formatEnvStats(envId, statsRow, this.health()) };
    } catch (error) {
      this.#tripCircuit(error, false);
      return { entries: [], historyTruncated: false, stats: formatEnvStats(envId, null, this.health()) };
    }
  }

  /** 带 `historyTruncated` 游标裁决与环境总预算摘要的 Network 分页查询。 */
  networkPage(envId: string, options?: { sinceId?: number; limit?: number }): TelemetryCursorPage<NetworkEntry> {
    if (this.#pendingPurgeEnvs.has(envId)) {
      return { entries: [], historyTruncated: false, stats: formatEnvStats(envId, null, this.health()) };
    }
    this.flush();
    const limit = clampQueryLimit(options?.limit);
    const hasSince = options?.sinceId !== undefined && Number.isFinite(options.sinceId);
    const sinceId = hasSince ? Math.max(0, Math.floor(options.sinceId!)) : 0;
    try {
      const stmts = this.#prepared();
      const rows = (
        hasSince ? stmts.selectNetworkSince.all(envId, sinceId, limit) : stmts.selectNetwork.all(envId, limit)
      ) as Array<Record<string, unknown>>;
      const entries = hasSince ? rows.map(toNetworkEntry) : rows.map(toNetworkEntry).reverse();
      const statsRow = readEnvStatsRow(stmts, envId);
      const historyTruncated = hasSince && (statsRow?.pruned_network_up_to_id ?? 0) > sinceId;
      return { entries, historyTruncated, stats: formatEnvStats(envId, statsRow, this.health()) };
    } catch (error) {
      this.#tripCircuit(error, false);
      return { entries: [], historyTruncated: false, stats: formatEnvStats(envId, null, this.health()) };
    }
  }

  /** 查询单个环境的遥测条数、逻辑字节占用、保留配额、最近裁剪时间与健康状态。 */
  telemetryStats(envId: string): TelemetryEnvStats {
    if (this.#pendingPurgeEnvs.has(envId)) return formatEnvStats(envId, null, this.health());
    this.flush();
    try {
      const statsRow = readEnvStatsRow(this.#prepared(), envId);
      return formatEnvStats(envId, statsRow, this.health());
    } catch (error) {
      this.#tripCircuit(error, false);
      return formatEnvStats(envId, null, this.health());
    }
  }

  /** 一键清空指定环境的全部诊断日志（不删环境、不影响邻环境、保留当前运行标签监听）。熔断态绝不跳过物理 DELETE，真失败显式抛错。 */
  clearEnvTelemetry(envId: string): TelemetryEnvStats {
    this.#bumpEnvGen(envId);
    this.#dropPendingForEnv(envId);
    for (const tabId of this.#collector.tabsOf(envId)) {
      this.#consoleCounts.delete(tabId);
      this.#networkCounts.delete(tabId);
    }
    this.#deleteEnvRowsStrict(envId);
    return this.telemetryStats(envId);
  }

  /** 该 tab 最后一次网络活动；从未活动返回 0（调用方按 idle 处理）。 */
  lastActivityAt(tabId: string): number {
    return this.#collector.lastActivityAt(tabId);
  }

  /** 该 tab 当前活跃的非长轮询在途请求数（超过 1.5s 的挂起流自动忽略）。 */
  inFlightCount(tabId: string): number {
    return this.#collector.inFlightCount(tabId);
  }

  /** 该 tab 最近一次主文档导航失败原因（`chrome-error://` 诊断）。 */
  lastNavigationError(tabId: string): NavigationErrorRecord | null {
    return this.#collector.lastNavigationError(tabId);
  }

  /** 停机/休眠时先落盘历史再清理内存映射并递增代际，防止旧缓冲复活。 */
  forgetEnv(envId: string): void {
    this.flush();
    this.#bumpEnvGen(envId);
    this.#dropPendingForEnv(envId);
    for (const tabId of this.#collector.tabsOf(envId)) {
      this.#consoleCounts.delete(tabId);
      this.#networkCounts.delete(tabId);
    }
    this.#collector.forgetEnv(envId);
  }

  /** 删除环境时彻底清空内存与 SQLite 遥测历史（不先 flush 待删环境的旧缓冲；物理删除失败时记入墓碑集合不阻断删环境）。 */
  clear(envId: string): void {
    this.#bumpEnvGen(envId);
    this.#dropPendingForEnv(envId);
    for (const tabId of this.#collector.tabsOf(envId)) {
      this.#consoleCounts.delete(tabId);
      this.#networkCounts.delete(tabId);
    }
    this.#collector.forgetEnv(envId);
    try {
      this.#deleteEnvRowsStrict(envId);
    } catch (error) {
      // 墓碑已登记并已打开熔断，不阻断删环境主流程；恢复可写后 retryWrites() 会优先物理清空
      console.warn(`[telemetry] clear(${envId}) 物理删除失败，已登记墓碑:`, extractErrorCode(error));
    }
  }

  attachSession(session: Session): void {
    this.#collector.attachSession(session);
  }

  attachTab(envId: string, tabId: string, webContents: WebContents): void {
    this.#collector.attachTab(envId, tabId, webContents);
  }

  detachTab(tabId: string): void {
    this.#consoleCounts.delete(tabId);
    this.#networkCounts.delete(tabId);
    this.#collector.detachTab(tabId);
  }

  detachSession(session: Session): void {
    this.#collector.detachSession(session);
  }

  /** 释放所有后台定时器（延迟 flush 与每小时清扫）。 */
  dispose(): void {
    this.#disposed = true;
    if (this.#flushTimer) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
  }

  #insertBatchInTx(
    stmts: PreparedStatements,
    consoleBatch: PendingConsoleRow[],
    networkBatch: PendingNetworkRow[],
  ): { consolePruneTabs: Set<string>; networkPruneTabs: Set<string>; touchedEnvs: Set<string> } {
    const consolePruneTabs = new Set<string>();
    const networkPruneTabs = new Set<string>();
    const touchedEnvs = new Set<string>();
    const envDeltas = new Map<string, EnvBatchDelta>();

    const addDelta = (envId: string, bytes: number, at: string) => {
      touchedEnvs.add(envId);
      const cur = envDeltas.get(envId);
      if (!cur) {
        envDeltas.set(envId, { rows: 1, bytes, minAt: at });
      } else {
        cur.rows += 1;
        cur.bytes += bytes;
        if (at < cur.minAt) cur.minAt = at;
      }
    };

    for (const row of consoleBatch) {
      stmts.insertConsole.run(row.envId, row.tabId, row.at, row.level, row.message, row.line, row.source, row.byteLen);
      addDelta(row.envId, row.byteLen, row.at);
      const next = (this.#consoleCounts.get(row.tabId) ?? 0) + 1;
      this.#consoleCounts.set(row.tabId, next);
      if (next % PRUNE_EVERY === 0) consolePruneTabs.add(row.tabId);
    }

    for (const row of networkBatch) {
      stmts.insertNetwork.run(
        row.envId,
        row.tabId,
        row.at,
        row.method,
        row.url,
        row.status,
        row.resourceType,
        row.error,
        row.byteLen,
      );
      addDelta(row.envId, row.byteLen, row.at);
      const next = (this.#networkCounts.get(row.tabId) ?? 0) + 1;
      this.#networkCounts.set(row.tabId, next);
      if (next % PRUNE_EVERY === 0) networkPruneTabs.add(row.tabId);
    }

    for (const [envId, delta] of envDeltas) {
      const existing = readEnvStatsRow(stmts, envId);
      if (!existing) {
        rebuildEnvStatsRow(stmts, envId);
      } else {
        const oldestAt =
          existing.oldest_at === null || delta.minAt < existing.oldest_at ? delta.minAt : existing.oldest_at;
        stmts.upsertEnvStats.run(
          envId,
          existing.row_count + delta.rows,
          existing.total_bytes + delta.bytes,
          oldestAt,
          existing.truncated_count,
          existing.last_prune_at,
          existing.min_console_id,
          existing.min_network_id,
          existing.pruned_console_up_to_id,
          existing.pruned_network_up_to_id,
        );
      }
    }

    return { consolePruneTabs, networkPruneTabs, touchedEnvs };
  }

  #safeTx<T>(fn: () => T): T {
    this.#db.exec('BEGIN');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch (rollbackError) {
        // 保留原始写错原因（例如 SQLITE_FULL 自动回滚后 ROLLBACK 会二次抛错）
        ignoreExpectedCleanupError(rollbackError, 'sqlite-no-active-tx', { context: 'telemetry.safeTx.rollback' });
      }
      throw error;
    }
  }

  #timed(write: () => void): void {
    const started = performance.now();
    try {
      write();
    } finally {
      this.#writes += 1;
      this.#writeMs += performance.now() - started;
    }
  }

  #tripCircuit(error: unknown, isPruneError: boolean): void {
    this.#circuitOpen = true;
    this.#retryable = true;
    this.#lastErrorCode = extractErrorCode(error);
    if (isPruneError) this.#pruneFailures += 1;
    // 清理已失效预编译句柄，避免恢复可写后继续持有损坏状态
    this.#stmts = undefined;
    if (this.#pendingConsole.length > 0 || this.#pendingNetwork.length > 0) {
      this.#droppedWrites += this.#pendingConsole.length + this.#pendingNetwork.length;
      this.#pendingConsole = [];
      this.#pendingNetwork = [];
    }
  }

  #scheduleFlush(): void {
    if (this.#disposed || this.#circuitOpen) return;
    if (this.#pendingConsole.length + this.#pendingNetwork.length >= FLUSH_BATCH_SIZE) {
      this.flush();
      return;
    }
    if (this.#flushTimer) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      this.flush();
    }, FLUSH_INTERVAL_MS);
    this.#flushTimer.unref?.();
  }

  #startSweepTimer(): void {
    if (this.#sweepTimer) return;
    this.#sweepTimer = setInterval(() => {
      this.sweepExpired();
    }, HOURLY_SWEEP_INTERVAL_MS);
    this.#sweepTimer.unref?.();
  }

  #envGenOf(envId: string): number {
    return this.#envGen.get(envId) ?? 0;
  }

  #bumpEnvGen(envId: string): void {
    this.#envGen.set(envId, this.#envGenOf(envId) + 1);
  }

  #dropPendingForEnv(envId: string): void {
    if (this.#pendingConsole.length > 0) {
      this.#pendingConsole = this.#pendingConsole.filter((row) => row.envId !== envId);
    }
    if (this.#pendingNetwork.length > 0) {
      this.#pendingNetwork = this.#pendingNetwork.filter((row) => row.envId !== envId);
    }
  }

  #deleteEnvRowsStrict(envId: string): void {
    const wasCircuitOpen = this.#circuitOpen;
    try {
      const stmts = this.#prepared();
      let deletedCount = 0;
      this.#safeTx(() => {
        const c = stmts.deleteEnvConsole.run(envId);
        const n = stmts.deleteEnvNetwork.run(envId);
        stmts.deleteEnvStats.run(envId);
        deletedCount = Number(c.changes ?? 0) + Number(n.changes ?? 0);
      });
      this.#pendingPurgeEnvs.delete(envId);
      if (deletedCount >= VACUUM_DELETE_THRESHOLD) reclaimStorageBestEffort(this.#db);
      if (wasCircuitOpen) {
        // 物理删除已成功，顺带探测是否可闭合熔断器（失败不覆盖已成功的删除事实）
        this.retryWrites();
      }
    } catch (error) {
      this.#pendingPurgeEnvs.add(envId);
      this.#tripCircuit(error, true);
      const code = extractErrorCode(error);
      const detail = error instanceof Error ? error.message : String(error);
      throw Object.assign(new Error(`清空环境 ${envId} 诊断日志失败（${code}）：${detail}`), {
        code,
        cause: error,
      });
    }
  }

  #writeConsole(envId: string, entry: ConsoleEntry): void {
    if (this.#circuitOpen || this.#pendingConsole.length >= MAX_PENDING_QUEUE_HARD_CAP) {
      this.#droppedWrites += 1;
      return;
    }
    const level = truncateUtf8(entry.level, MAX_META_FIELD_BYTES);
    const message = truncateUtf8(redactInlineCredentials(entry.message), MAX_FIELD_BYTES);
    const source = truncateUtf8(shortSource(redactInlineCredentials(entry.source)), MAX_META_FIELD_BYTES);
    const at = entry.at;
    const tabId = truncateUtf8(entry.tabId ?? '', MAX_META_FIELD_BYTES);
    const byteLen = consoleByteLen(level, message, source, at, tabId);

    this.#pendingConsole.push({
      envId,
      gen: this.#envGenOf(envId),
      tabId,
      at,
      level,
      message,
      line: entry.line,
      source,
      byteLen,
    });
    this.#scheduleFlush();
  }

  #writeNetwork(envId: string, entry: NetworkEntry): void {
    if (this.#circuitOpen || this.#pendingNetwork.length >= MAX_PENDING_QUEUE_HARD_CAP) {
      this.#droppedWrites += 1;
      return;
    }
    const method = truncateUtf8(entry.method, MAX_META_FIELD_BYTES);
    const url = truncateUtf8(redactInlineCredentials(entry.url), MAX_FIELD_BYTES);
    const resourceType = truncateUtf8(entry.resourceType, MAX_META_FIELD_BYTES);
    const error = truncateUtf8(redactInlineCredentials(entry.error ?? ''), MAX_META_FIELD_BYTES);
    const at = entry.at;
    const tabId = truncateUtf8(entry.tabId ?? '', MAX_META_FIELD_BYTES);
    const byteLen = networkByteLen(method, url, resourceType, error, at, tabId);

    this.#pendingNetwork.push({
      envId,
      gen: this.#envGenOf(envId),
      tabId,
      at,
      method,
      url,
      status: entry.status,
      resourceType,
      error,
      byteLen,
    });
    this.#scheduleFlush();
  }
}
