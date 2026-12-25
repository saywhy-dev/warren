import type { Session, WebContents } from 'electron';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type {
  ConsoleEntry,
  NetworkEntry,
  TelemetryCursorPage,
  TelemetryEnvStats,
  TelemetryHealthState,
  TelemetryQuotaLimits,
} from '../shared/types/browser.ts';
import { redactUrl } from './browser/redact.ts';

export type { ConsoleEntry, NetworkEntry } from '../shared/types/browser.ts';

export interface NavigationErrorRecord {
  url: string;
  error: string;
  at: string;
}

export interface TelemetryOptions {
  /** 可注入时钟（epoch ms），便于受控时钟与 7 天保留期单测。默认 `Date.now`。 */
  now?: () => number;
  /** 是否启动微步回填与每小时静默环境过期清扫定时器。默认 `true`。 */
  autoBackgroundSweep?: boolean;
}

export interface BackfillStepResult {
  updatedRows: number;
  pending: boolean;
}

/** 四级遥测配额单源常量：单次查询 300 / 单活跃标签 300 / 单环境 6,000 行 & 16 MiB & 7 天。 */
export const TELEMETRY_LIMITS: TelemetryQuotaLimits = Object.freeze({
  perQueryLimit: 300,
  perActiveTabLimit: 300,
  perEnvMaxRows: 6_000,
  perEnvMaxBytes: 16 * 1024 * 1024,
  retentionDays: 7,
});

const RETENTION_MS = TELEMETRY_LIMITS.retentionDays * 86_400_000;

/** 攒够这么多条才按单活跃标签做一次 300 条裁剪。 */
const PRUNE_EVERY = 50;

/** 批量落盘阈值：单页并发加载 50-150 个资源时合并进同一事务，避免主线程 I/O 抖动。 */
const FLUSH_BATCH_SIZE = 50;
const FLUSH_INTERVAL_MS = 250;

/** 单字段 UTF-8 字节封顶（<= 8192 bytes），截断处补 `…[truncated]` 且绝不切断多字节字符。 */
const MAX_FIELD_BYTES = 8192;
const MAX_META_FIELD_BYTES = 512;
const TRUNCATED_SUFFIX = '…[truncated]';
const TRUNCATED_SUFFIX_BUF = Buffer.from(TRUNCATED_SUFFIX, 'utf8');

/** 存量老库非阻塞回填每批行数上限与微步调度间隔。 */
const BACKFILL_BATCH_SIZE = 500;
const BACKFILL_TICK_MS = 10;

/** 静默环境后台过期清扫周期（1 小时）。 */
const HOURLY_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const SWEEP_MAX_ENVS_PER_RUN = 50;

/** 跨表水位淘汰单轮候选块大小与 SQLite IN 绑定参数块上限。 */
const EVICT_CHUNK_SIZE = 500;
const DELETE_ID_BATCH_SIZE = 500;

/** 物理空闲页与 WAL 回收触发阈值（单次 flush 累计淘汰行数达到后执行）。 */
const VACUUM_DELETE_THRESHOLD = 200;
const INCREMENTAL_VACUUM_PAGES = 256;

/** 熔断未打开时的内存待刷队列硬上限，防止异常高频写入造成 OOM。 */
const MAX_PENDING_QUEUE_HARD_CAP = 2_000;

/** 超过此毫秒仍未结束的在途请求视为长轮询/流式请求，不再阻塞 networkidle。 */
const STALE_INFLIGHT_MS = 1500;

/** 不计入 networkidle 在途计数的非页面就绪类资源。 */
const IGNORED_INFLIGHT_TYPES = new Set(['webSocket', 'media', 'ping', 'cspReport', 'other']);

const INLINE_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi;
const USERINFO_URL_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/@\s"'<>()]+)@/gi;
const KNOWN_SQLITE_CODE_RE = /SQLITE_[A-Z_]+/;

interface PendingConsoleRow {
  envId: string;
  gen: number;
  tabId: string;
  at: string;
  level: string;
  message: string;
  line: number;
  source: string;
  byteLen: number;
}

interface PendingNetworkRow {
  envId: string;
  gen: number;
  tabId: string;
  at: string;
  method: string;
  url: string;
  status: number;
  resourceType: string;
  error: string;
  byteLen: number;
}

interface EnvStatsRow {
  row_count: number;
  total_bytes: number;
  oldest_at: string | null;
  truncated_count: number;
  last_prune_at: string | null;
  min_console_id: number | null;
  min_network_id: number | null;
  pruned_console_up_to_id: number;
  pruned_network_up_to_id: number;
}

interface PrunedTableDelta {
  count: number;
  bytes: number;
  maxId: number;
}

interface CandidateRow {
  id: number;
  at: string;
  byte_len: number;
}

interface PreparedStatements {
  insertConsole: StatementSync;
  insertNetwork: StatementSync;
  selectConsoleTabOverflow: StatementSync;
  selectNetworkTabOverflow: StatementSync;
  selectExpiredConsoleAgg: StatementSync;
  deleteExpiredConsole: StatementSync;
  selectExpiredNetworkAgg: StatementSync;
  deleteExpiredNetwork: StatementSync;
  selectOldestConsole: StatementSync;
  selectOldestNetwork: StatementSync;
  selectConsole: StatementSync;
  selectNetwork: StatementSync;
  selectConsoleSince: StatementSync;
  selectNetworkSince: StatementSync;
  selectEnvStats: StatementSync;
  upsertEnvStats: StatementSync;
  selectEnvAggregates: StatementSync;
  deleteEnvConsole: StatementSync;
  deleteEnvNetwork: StatementSync;
  deleteEnvStats: StatementSync;
  hasLegacyConsole: StatementSync;
  hasLegacyNetwork: StatementSync;
  hasMissingStats: StatementSync;
  selectLegacyConsoleBatch: StatementSync;
  selectLegacyNetworkBatch: StatementSync;
  updateConsoleByteLen: StatementSync;
  updateNetworkByteLen: StatementSync;
  selectMissingStatsEnvs: StatementSync;
  selectExpiredStatsEnvs: StatementSync;
  selectOverBudgetStatsEnvs: StatementSync;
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
  #consoleCounts = new Map<string, number>();
  #networkCounts = new Map<string, number>();
  #envTabs = new Map<string, Set<string>>();
  #tabToEnv = new Map<string, string>();
  #webContentsToTab = new Map<number, string>();
  #tabConsoleListeners = new Map<string, { wc: WebContents; listener: (...args: unknown[]) => void }>();
  #sessions = new Set<Session>();
  #lastActivity = new Map<string, number>();
  /** per-tab 在途请求表：`tabId -> Map<requestId, startedAt>`。 */
  #inFlight = new Map<string, Map<number, number>>();
  /** per-tab 最近一次主文档导航失败记录（用于诊断 `chrome-error://` 页）。 */
  #lastNavError = new Map<string, NavigationErrorRecord>();
  /** 环境遥测代际（clear / clearEnvTelemetry / forgetEnv 递增，防旧缓冲复活）。 */
  #envGen = new Map<string, number>();
  /** 环境监听绑定代际（clear / forgetEnv 递增，防已解绑旧监听残留写入）。 */
  #lifecycleGen = new Map<string, number>();
  #pendingConsole: PendingConsoleRow[] = [];
  #pendingNetwork: PendingNetworkRow[] = [];
  #flushTimer?: ReturnType<typeof setTimeout>;
  #backfillTimer?: ReturnType<typeof setTimeout>;
  #sweepTimer?: ReturnType<typeof setInterval>;
  #disposed = false;
  #backfillPending = false;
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
    this.#backfillPending = this.#probeBackfillPending();
    if (this.#autoBackgroundSweep) {
      if (this.#backfillPending) this.#scheduleBackfillTick();
      this.#startSweepTimer();
    }
  }

  #prepared(): PreparedStatements {
    if (!this.#stmts) {
      this.#stmts = {
        insertConsole: this.#db.prepare(
          'INSERT INTO console_entries (env_id, tab_id, at, level, message, line, source, byte_len) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ),
        insertNetwork: this.#db.prepare(
          'INSERT INTO network_entries (env_id, tab_id, at, method, url, status, resource_type, error, byte_len) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ),
        selectConsoleTabOverflow: this.#db.prepare(
          `SELECT id, env_id, byte_len FROM console_entries
           WHERE tab_id = ? AND id NOT IN (
             SELECT id FROM console_entries WHERE tab_id = ? ORDER BY id DESC LIMIT ?
           )`,
        ),
        selectNetworkTabOverflow: this.#db.prepare(
          `SELECT id, env_id, byte_len FROM network_entries
           WHERE tab_id = ? AND id NOT IN (
             SELECT id FROM network_entries WHERE tab_id = ? ORDER BY id DESC LIMIT ?
           )`,
        ),
        selectExpiredConsoleAgg: this.#db.prepare(
          'SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_len), 0) AS bytes, COALESCE(MAX(id), 0) AS max_id FROM console_entries WHERE env_id = ? AND at < ?',
        ),
        deleteExpiredConsole: this.#db.prepare('DELETE FROM console_entries WHERE env_id = ? AND at < ?'),
        selectExpiredNetworkAgg: this.#db.prepare(
          'SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_len), 0) AS bytes, COALESCE(MAX(id), 0) AS max_id FROM network_entries WHERE env_id = ? AND at < ?',
        ),
        deleteExpiredNetwork: this.#db.prepare('DELETE FROM network_entries WHERE env_id = ? AND at < ?'),
        selectOldestConsole: this.#db.prepare(
          'SELECT id, at, byte_len FROM console_entries WHERE env_id = ? ORDER BY at ASC, id ASC LIMIT ?',
        ),
        selectOldestNetwork: this.#db.prepare(
          'SELECT id, at, byte_len FROM network_entries WHERE env_id = ? ORDER BY at ASC, id ASC LIMIT ?',
        ),
        selectConsole: this.#db.prepare(
          `SELECT id, at, level, message, line, source, tab_id FROM console_entries
           WHERE env_id = ? ORDER BY id DESC LIMIT ?`,
        ),
        selectNetwork: this.#db.prepare(
          `SELECT id, at, method, url, status, resource_type, error, tab_id FROM network_entries
           WHERE env_id = ? ORDER BY id DESC LIMIT ?`,
        ),
        selectConsoleSince: this.#db.prepare(
          `SELECT id, at, level, message, line, source, tab_id FROM console_entries
           WHERE env_id = ? AND id > ? ORDER BY id ASC LIMIT ?`,
        ),
        selectNetworkSince: this.#db.prepare(
          `SELECT id, at, method, url, status, resource_type, error, tab_id FROM network_entries
           WHERE env_id = ? AND id > ? ORDER BY id ASC LIMIT ?`,
        ),
        selectEnvStats: this.#db.prepare(
          `SELECT row_count, total_bytes, oldest_at, truncated_count, last_prune_at,
                  min_console_id, min_network_id, pruned_console_up_to_id, pruned_network_up_to_id
           FROM telemetry_env_stats WHERE env_id = ?`,
        ),
        upsertEnvStats: this.#db.prepare(
          `INSERT INTO telemetry_env_stats (
             env_id, row_count, total_bytes, oldest_at, truncated_count, last_prune_at,
             min_console_id, min_network_id, pruned_console_up_to_id, pruned_network_up_to_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(env_id) DO UPDATE SET
             row_count = excluded.row_count,
             total_bytes = excluded.total_bytes,
             oldest_at = excluded.oldest_at,
             truncated_count = excluded.truncated_count,
             last_prune_at = excluded.last_prune_at,
             min_console_id = excluded.min_console_id,
             min_network_id = excluded.min_network_id,
             pruned_console_up_to_id = excluded.pruned_console_up_to_id,
             pruned_network_up_to_id = excluded.pruned_network_up_to_id`,
        ),
        selectEnvAggregates: this.#db.prepare(
          `SELECT
             (SELECT COUNT(*) FROM console_entries WHERE env_id = ?) +
               (SELECT COUNT(*) FROM network_entries WHERE env_id = ?) AS row_count,
             (SELECT COALESCE(SUM(byte_len), 0) FROM console_entries WHERE env_id = ?) +
               (SELECT COALESCE(SUM(byte_len), 0) FROM network_entries WHERE env_id = ?) AS total_bytes,
             (SELECT MIN(at) FROM console_entries WHERE env_id = ?) AS min_console_at,
             (SELECT MIN(at) FROM network_entries WHERE env_id = ?) AS min_network_at,
             (SELECT MIN(id) FROM console_entries WHERE env_id = ?) AS min_console_id,
             (SELECT MIN(id) FROM network_entries WHERE env_id = ?) AS min_network_id`,
        ),
        deleteEnvConsole: this.#db.prepare('DELETE FROM console_entries WHERE env_id = ?'),
        deleteEnvNetwork: this.#db.prepare('DELETE FROM network_entries WHERE env_id = ?'),
        deleteEnvStats: this.#db.prepare('DELETE FROM telemetry_env_stats WHERE env_id = ?'),
        hasLegacyConsole: this.#db.prepare('SELECT 1 FROM console_entries WHERE byte_len = 0 LIMIT 1'),
        hasLegacyNetwork: this.#db.prepare('SELECT 1 FROM network_entries WHERE byte_len = 0 LIMIT 1'),
        hasMissingStats: this.#db.prepare(
          `SELECT 1 FROM (
             SELECT env_id FROM console_entries
             WHERE NOT EXISTS (SELECT 1 FROM telemetry_env_stats s WHERE s.env_id = console_entries.env_id)
             UNION ALL
             SELECT env_id FROM network_entries
             WHERE NOT EXISTS (SELECT 1 FROM telemetry_env_stats s WHERE s.env_id = network_entries.env_id)
           ) LIMIT 1`,
        ),
        selectLegacyConsoleBatch: this.#db.prepare(
          `SELECT id, env_id, level, message, source, at, tab_id
           FROM console_entries WHERE byte_len = 0 ORDER BY id ASC LIMIT ?`,
        ),
        selectLegacyNetworkBatch: this.#db.prepare(
          `SELECT id, env_id, method, url, resource_type, error, at, tab_id
           FROM network_entries WHERE byte_len = 0 ORDER BY id ASC LIMIT ?`,
        ),
        updateConsoleByteLen: this.#db.prepare('UPDATE console_entries SET byte_len = ? WHERE id = ?'),
        updateNetworkByteLen: this.#db.prepare('UPDATE network_entries SET byte_len = ? WHERE id = ?'),
        selectMissingStatsEnvs: this.#db.prepare(
          `SELECT DISTINCT env_id FROM (
             SELECT env_id FROM console_entries
             WHERE NOT EXISTS (SELECT 1 FROM telemetry_env_stats s WHERE s.env_id = console_entries.env_id)
             UNION
             SELECT env_id FROM network_entries
             WHERE NOT EXISTS (SELECT 1 FROM telemetry_env_stats s WHERE s.env_id = network_entries.env_id)
           ) LIMIT ?`,
        ),
        selectExpiredStatsEnvs: this.#db.prepare(
          'SELECT env_id FROM telemetry_env_stats WHERE oldest_at IS NOT NULL AND oldest_at < ? LIMIT ?',
        ),
        selectOverBudgetStatsEnvs: this.#db.prepare(
          `SELECT env_id FROM telemetry_env_stats
           WHERE row_count > ? OR total_bytes > ? OR (oldest_at IS NOT NULL AND oldest_at < ?)`,
        ),
      };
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
        } catch {
          // 事务可能已由 SQLite 自动回滚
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
        if (deletedCount >= VACUUM_DELETE_THRESHOLD) this.#reclaimStorageBestEffort();
      }

      this.#circuitOpen = false;
      this.#lastErrorCode = undefined;
      this.#retryable = true;
      this.#stmts = undefined;
      this.#backfillPending = this.#probeBackfillPending();
      if (this.#autoBackgroundSweep && !this.#disposed && this.#backfillPending) {
        this.#scheduleBackfillTick();
      }
    } catch (error) {
      this.#tripCircuit(error, this.#pendingPurgeEnvs.size > 0);
    }
    return this.health();
  }

  /** 非阻塞微步回填：每批最多处理 `<= 500` 行存量 `byte_len = 0` 记录与缺失的环境汇总表；完成时主动裁剪超预算静默老环境。 */
  runBackfillStep(batchSize = BACKFILL_BATCH_SIZE): BackfillStepResult {
    if (this.#disposed || this.#circuitOpen) {
      return { updatedRows: 0, pending: this.#backfillPending };
    }
    const limit = Math.max(1, Math.min(BACKFILL_BATCH_SIZE, Math.floor(batchSize)));
    try {
      const stmts = this.#prepared();
      let updatedRows = 0;
      let stillPending = false;
      let totalDeleted = 0;
      this.#safeTx(() => {
        const touchedEnvs = new Set<string>();
        const consoleRows = stmts.selectLegacyConsoleBatch.all(limit) as Array<Record<string, unknown>>;
        for (const row of consoleRows) {
          const byteLen = Math.max(
            1,
            consoleByteLen(
              String(row.level ?? ''),
              String(row.message ?? ''),
              String(row.source ?? ''),
              String(row.at ?? ''),
              String(row.tab_id ?? ''),
            ),
          );
          stmts.updateConsoleByteLen.run(byteLen, Number(row.id));
          touchedEnvs.add(String(row.env_id ?? ''));
          updatedRows += 1;
        }
        const remaining = limit - updatedRows;
        if (remaining > 0) {
          const networkRows = stmts.selectLegacyNetworkBatch.all(remaining) as Array<Record<string, unknown>>;
          for (const row of networkRows) {
            const byteLen = Math.max(
              1,
              networkByteLen(
                String(row.method ?? ''),
                String(row.url ?? ''),
                String(row.resource_type ?? ''),
                String(row.error ?? ''),
                String(row.at ?? ''),
                String(row.tab_id ?? ''),
              ),
            );
            stmts.updateNetworkByteLen.run(byteLen, Number(row.id));
            touchedEnvs.add(String(row.env_id ?? ''));
            updatedRows += 1;
          }
        }
        if (updatedRows === 0) {
          const missingEnvs = stmts.selectMissingStatsEnvs.all(limit) as Array<{ env_id: string }>;
          for (const item of missingEnvs) {
            touchedEnvs.add(String(item.env_id));
          }
        }
        for (const envId of touchedEnvs) {
          this.#rebuildEnvStatsRow(stmts, envId);
        }
        stillPending = this.#probeBackfillPendingUnsafe(stmts);
        if (!stillPending) {
          const nowMs = this.#now();
          const nowIso = new Date(nowMs).toISOString();
          const cutoffIso = new Date(nowMs - RETENTION_MS).toISOString();
          const overBudgetEnvs = stmts.selectOverBudgetStatsEnvs.all(
            TELEMETRY_LIMITS.perEnvMaxRows,
            TELEMETRY_LIMITS.perEnvMaxBytes,
            cutoffIso,
          ) as Array<{ env_id: string }>;
          for (const item of overBudgetEnvs) {
            totalDeleted += this.#pruneEnvInTx(stmts, String(item.env_id), nowMs, nowIso);
          }
        }
      });
      if (totalDeleted >= VACUUM_DELETE_THRESHOLD) this.#reclaimStorageBestEffort();
      this.#backfillPending = stillPending;
      return { updatedRows, pending: stillPending };
    } catch (error) {
      this.#tripCircuit(error, true);
      return { updatedRows: 0, pending: this.#backfillPending };
    }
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
          totalDeleted += this.#pruneEnvInTx(stmts, envId, nowMs, nowIso);
        });
      }
      if (totalDeleted >= VACUUM_DELETE_THRESHOLD) this.#reclaimStorageBestEffort();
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

    const consolePruneTabs = new Set<string>();
    const networkPruneTabs = new Set<string>();
    const touchedEnvs = new Set<string>();
    let totalDeleted = 0;
    let inPrunePhase = false;

    try {
      const stmts = this.#prepared();
      const nowMs = this.#now();
      const nowIso = new Date(nowMs).toISOString();

      this.#timed(() => {
        this.#safeTx(() => {
          const envDeltas = new Map<string, { rows: number; bytes: number; minAt: string }>();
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
            stmts.insertConsole.run(
              row.envId,
              row.tabId,
              row.at,
              row.level,
              row.message,
              row.line,
              row.source,
              row.byteLen,
            );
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
            const existing = this.#readStatsRow(stmts, envId);
            if (!existing) {
              this.#rebuildEnvStatsRow(stmts, envId);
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

          inPrunePhase = true;
          const tabPruneTouched = new Set<string>();
          for (const tabId of consolePruneTabs) {
            const pruned = this.#pruneTabOverflow(stmts, 'console_entries', tabId, nowIso, tabPruneTouched);
            totalDeleted += pruned;
          }
          for (const tabId of networkPruneTabs) {
            const pruned = this.#pruneTabOverflow(stmts, 'network_entries', tabId, nowIso, tabPruneTouched);
            totalDeleted += pruned;
          }
          for (const envId of tabPruneTouched) touchedEnvs.add(envId);

          for (const envId of touchedEnvs) {
            totalDeleted += this.#pruneEnvInTx(stmts, envId, nowMs, nowIso);
          }
        });
      });

      if (totalDeleted >= VACUUM_DELETE_THRESHOLD) {
        this.#reclaimStorageBestEffort();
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
      return {
        entries: [],
        historyTruncated: false,
        stats: this.#emptyEnvStats(envId),
      };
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
      const statsRow = this.#readStatsRow(stmts, envId);
      const historyTruncated = hasSince && (statsRow?.pruned_console_up_to_id ?? 0) > sinceId;
      return {
        entries,
        historyTruncated,
        stats: this.#formatEnvStats(envId, statsRow),
      };
    } catch (error) {
      this.#tripCircuit(error, false);
      return {
        entries: [],
        historyTruncated: false,
        stats: this.#emptyEnvStats(envId),
      };
    }
  }

  /** 带 `historyTruncated` 游标裁决与环境总预算摘要的 Network 分页查询。 */
  networkPage(envId: string, options?: { sinceId?: number; limit?: number }): TelemetryCursorPage<NetworkEntry> {
    if (this.#pendingPurgeEnvs.has(envId)) {
      return {
        entries: [],
        historyTruncated: false,
        stats: this.#emptyEnvStats(envId),
      };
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
      const statsRow = this.#readStatsRow(stmts, envId);
      const historyTruncated = hasSince && (statsRow?.pruned_network_up_to_id ?? 0) > sinceId;
      return {
        entries,
        historyTruncated,
        stats: this.#formatEnvStats(envId, statsRow),
      };
    } catch (error) {
      this.#tripCircuit(error, false);
      return {
        entries: [],
        historyTruncated: false,
        stats: this.#emptyEnvStats(envId),
      };
    }
  }

  /** 查询单个环境的遥测条数、逻辑字节占用、保留配额、最近裁剪时间与健康状态。 */
  telemetryStats(envId: string): TelemetryEnvStats {
    if (this.#pendingPurgeEnvs.has(envId)) return this.#emptyEnvStats(envId);
    this.flush();
    try {
      const stmts = this.#prepared();
      const statsRow = this.#readStatsRow(stmts, envId);
      return this.#formatEnvStats(envId, statsRow);
    } catch (error) {
      this.#tripCircuit(error, false);
      return this.#emptyEnvStats(envId);
    }
  }

  /** 一键清空指定环境的全部诊断日志（不删环境、不影响邻环境、保留当前运行标签监听）。熔断态绝不跳过物理 DELETE，真失败显式抛错。 */
  clearEnvTelemetry(envId: string): TelemetryEnvStats {
    this.#bumpEnvGen(envId);
    this.#dropPendingForEnv(envId);
    for (const tabId of this.#envTabs.get(envId) ?? []) {
      this.#consoleCounts.delete(tabId);
      this.#networkCounts.delete(tabId);
    }
    this.#deleteEnvRowsStrict(envId);
    return this.telemetryStats(envId);
  }

  /** 该 tab 最后一次网络活动；从未活动返回 0（调用方按 idle 处理）。 */
  lastActivityAt(tabId: string): number {
    return this.#lastActivity.get(tabId) ?? 0;
  }

  /** 该 tab 当前活跃的非长轮询在途请求数（超过 1.5s 的挂起流自动忽略）。 */
  inFlightCount(tabId: string): number {
    const map = this.#inFlight.get(tabId);
    if (!map || map.size === 0) return 0;
    const now = this.#now();
    for (const [reqId, startedAt] of [...map.entries()]) {
      if (now - startedAt > STALE_INFLIGHT_MS) map.delete(reqId);
    }
    return map.size;
  }

  /** 该 tab 最近一次主文档导航失败原因（`chrome-error://` 诊断）。 */
  lastNavigationError(tabId: string): NavigationErrorRecord | null {
    return this.#lastNavError.get(tabId) ?? null;
  }

  /** 停机/休眠时先落盘历史再清理内存映射并递增代际，防止旧缓冲复活。 */
  forgetEnv(envId: string): void {
    this.flush();
    this.#bumpEnvGen(envId);
    this.#bumpLifecycleGen(envId);
    this.#dropPendingForEnv(envId);
    for (const tabId of [...(this.#envTabs.get(envId) ?? [])]) {
      this.detachTab(tabId);
    }
    this.#envTabs.delete(envId);
  }

  /** 删除环境时彻底清空内存与 SQLite 遥测历史（不先 flush 待删环境的旧缓冲；物理删除失败时记入墓碑集合不阻断删环境）。 */
  clear(envId: string): void {
    this.#bumpEnvGen(envId);
    this.#bumpLifecycleGen(envId);
    this.#dropPendingForEnv(envId);
    for (const tabId of [...(this.#envTabs.get(envId) ?? [])]) {
      this.detachTab(tabId);
    }
    this.#envTabs.delete(envId);
    try {
      this.#deleteEnvRowsStrict(envId);
    } catch {
      // 墓碑已登记并已打开熔断，不阻断删环境主流程；恢复可写后 retryWrites() 会优先物理清空
    }
  }

  attachSession(session: Session): void {
    if (this.#sessions.has(session)) return;
    this.#sessions.add(session);
    try {
      session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
        try {
          const tabId =
            details.webContentsId === undefined ? undefined : this.#webContentsToTab.get(details.webContentsId);
          if (tabId) {
            const type = String(details.resourceType ?? '');
            const isFavicon = /\/favicon\.ico(\?|$)/i.test(details.url);
            if (!IGNORED_INFLIGHT_TYPES.has(type) && !isFavicon) {
              let map = this.#inFlight.get(tabId);
              if (!map) {
                map = new Map<number, number>();
                this.#inFlight.set(tabId, map);
              }
              const now = this.#now();
              map.set(details.id, now);
              this.#lastActivity.set(tabId, now);
            }
            if (type === 'mainFrame') {
              this.#lastNavError.delete(tabId);
            }
          }
        } catch {
          // 遥测永远不能阻断请求
        }
        callback({});
      });

      session.webRequest.onCompleted({ urls: ['<all_urls>'] }, (details) => {
        try {
          const tabId =
            details.webContentsId === undefined ? undefined : this.#webContentsToTab.get(details.webContentsId);
          if (!tabId) return;
          const now = this.#now();
          this.#inFlight.get(tabId)?.delete(details.id);
          const envId = this.#tabToEnv.get(tabId);
          if (!envId) return;
          this.#writeNetwork(envId, {
            method: details.method,
            url: details.url,
            status: details.statusCode,
            resourceType: String(details.resourceType ?? ''),
            at: new Date(now).toISOString(),
            tabId,
          });
          this.#lastActivity.set(tabId, now);
        } catch {
          // 遥测永远不能影响页面本身
        }
      });

      session.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, (details) => {
        try {
          const tabId =
            details.webContentsId === undefined ? undefined : this.#webContentsToTab.get(details.webContentsId);
          if (!tabId) return;
          const now = this.#now();
          this.#inFlight.get(tabId)?.delete(details.id);
          const nowIso = new Date(now).toISOString();
          if (String(details.resourceType ?? '') === 'mainFrame' && details.error !== 'net::ERR_ABORTED') {
            this.#lastNavError.set(tabId, { url: details.url, error: details.error, at: nowIso });
          }
          const envId = this.#tabToEnv.get(tabId);
          if (!envId) return;
          this.#writeNetwork(envId, {
            method: details.method,
            url: details.url,
            status: 0,
            resourceType: String(details.resourceType ?? ''),
            at: nowIso,
            tabId,
            error: details.error,
          });
          this.#lastActivity.set(tabId, now);
        } catch {
          // 遥测永远不能影响页面本身
        }
      });
    } catch {
      // 网络摘要挂不上不影响环境可用
    }
  }

  attachTab(envId: string, tabId: string, webContents: WebContents): void {
    const existing = this.#tabConsoleListeners.get(tabId);
    if (existing) {
      try {
        existing.wc.off('console-message', existing.listener as never);
      } catch {
        // 已销毁
      }
      this.#tabConsoleListeners.delete(tabId);
    }
    const tabs = this.#envTabs.get(envId) ?? new Set<string>();
    tabs.add(tabId);
    this.#envTabs.set(envId, tabs);
    this.#tabToEnv.set(tabId, envId);
    this.#webContentsToTab.set(webContents.id, tabId);
    const boundLifecycleGen = this.#lifecycleGenOf(envId);

    const onConsole = (...args: unknown[]) => {
      try {
        if (this.#lifecycleGenOf(envId) !== boundLifecycleGen) return;
        if (this.#tabConsoleListeners.get(tabId)?.listener !== onConsole) return;
        const first = args[0] as Record<string, unknown> | undefined;
        const event = first && typeof first === 'object' && 'message' in first ? first : undefined;
        const level = event ? String(event.level ?? '') : String(args[1] ?? '');
        const message = event ? String(event.message ?? '') : String(args[2] ?? '');
        const line = event ? Number(event.lineNumber ?? 0) : Number(args[3] ?? 0);
        const source = event ? String(event.sourceId ?? '') : String(args[4] ?? '');
        this.#writeConsole(envId, {
          level: normalizeLevel(level),
          message,
          line,
          source,
          at: new Date(this.#now()).toISOString(),
          tabId,
        });
      } catch {
        // 遥测永远不能影响页面本身
      }
    };
    this.#tabConsoleListeners.set(tabId, { wc: webContents, listener: onConsole });
    webContents.on('console-message', onConsole as never);
  }

  detachTab(tabId: string): void {
    const bound = this.#tabConsoleListeners.get(tabId);
    if (bound) {
      try {
        bound.wc.off('console-message', bound.listener as never);
      } catch {
        // webContents 可能已销毁
      }
      this.#tabConsoleListeners.delete(tabId);
    }
    this.#lastActivity.delete(tabId);
    this.#inFlight.delete(tabId);
    this.#lastNavError.delete(tabId);
    this.#consoleCounts.delete(tabId);
    this.#networkCounts.delete(tabId);
    this.#tabToEnv.delete(tabId);
    for (const tabs of this.#envTabs.values()) tabs.delete(tabId);
    for (const [id, mapped] of this.#webContentsToTab) {
      if (mapped === tabId) this.#webContentsToTab.delete(id);
    }
  }

  detachSession(session: Session): void {
    if (!this.#sessions.delete(session)) return;
    try {
      session.webRequest.onBeforeRequest(null);
      session.webRequest.onCompleted(null);
      session.webRequest.onErrorOccurred(null);
    } catch {
      // session 可能已经销毁
    }
  }

  /** 释放所有后台定时器（微步回填、延迟 flush 与每小时清扫）。 */
  dispose(): void {
    this.#disposed = true;
    if (this.#flushTimer) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    if (this.#backfillTimer) {
      clearTimeout(this.#backfillTimer);
      this.#backfillTimer = undefined;
    }
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = undefined;
    }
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
      } catch {
        // 保留原始写错原因（例如 SQLITE_FULL 自动回滚后 ROLLBACK 会二次抛错）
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

  #scheduleBackfillTick(): void {
    if (this.#disposed || this.#circuitOpen || !this.#backfillPending || this.#backfillTimer) return;
    this.#backfillTimer = setTimeout(() => {
      this.#backfillTimer = undefined;
      const result = this.runBackfillStep();
      if (result.pending && !this.#disposed && !this.#circuitOpen) {
        this.#scheduleBackfillTick();
      }
    }, BACKFILL_TICK_MS);
    this.#backfillTimer.unref?.();
  }

  #startSweepTimer(): void {
    if (this.#sweepTimer) return;
    this.#sweepTimer = setInterval(() => {
      this.sweepExpired();
    }, HOURLY_SWEEP_INTERVAL_MS);
    this.#sweepTimer.unref?.();
  }

  #probeBackfillPending(): boolean {
    try {
      return this.#probeBackfillPendingUnsafe(this.#prepared());
    } catch {
      return false;
    }
  }

  #probeBackfillPendingUnsafe(stmts: PreparedStatements): boolean {
    if (stmts.hasLegacyConsole.get()) return true;
    if (stmts.hasLegacyNetwork.get()) return true;
    if (stmts.hasMissingStats.get()) return true;
    return false;
  }

  #envGenOf(envId: string): number {
    return this.#envGen.get(envId) ?? 0;
  }

  #bumpEnvGen(envId: string): void {
    this.#envGen.set(envId, this.#envGenOf(envId) + 1);
  }

  #lifecycleGenOf(envId: string): number {
    return this.#lifecycleGen.get(envId) ?? 0;
  }

  #bumpLifecycleGen(envId: string): void {
    this.#lifecycleGen.set(envId, this.#lifecycleGenOf(envId) + 1);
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
      if (deletedCount >= VACUUM_DELETE_THRESHOLD) this.#reclaimStorageBestEffort();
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

  #readStatsRow(stmts: PreparedStatements, envId: string): EnvStatsRow | null {
    const row = stmts.selectEnvStats.get(envId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      row_count: Number(row.row_count ?? 0),
      total_bytes: Number(row.total_bytes ?? 0),
      oldest_at: row.oldest_at === null || row.oldest_at === undefined ? null : String(row.oldest_at),
      truncated_count: Number(row.truncated_count ?? 0),
      last_prune_at: row.last_prune_at === null || row.last_prune_at === undefined ? null : String(row.last_prune_at),
      min_console_id:
        row.min_console_id === null || row.min_console_id === undefined ? null : Number(row.min_console_id),
      min_network_id:
        row.min_network_id === null || row.min_network_id === undefined ? null : Number(row.min_network_id),
      pruned_console_up_to_id: Number(row.pruned_console_up_to_id ?? 0),
      pruned_network_up_to_id: Number(row.pruned_network_up_to_id ?? 0),
    };
  }

  #rebuildEnvStatsRow(
    stmts: PreparedStatements,
    envId: string,
    extraTruncatedCount = 0,
    lastPruneAt?: string | null,
    prunedConsoleUpToId = 0,
    prunedNetworkUpToId = 0,
  ): EnvStatsRow {
    const prev = this.#readStatsRow(stmts, envId);
    const agg = stmts.selectEnvAggregates.get(envId, envId, envId, envId, envId, envId, envId, envId) as Record<
      string,
      unknown
    >;
    const rowCount = Number(agg.row_count ?? 0);
    const totalBytes = Number(agg.total_bytes ?? 0);
    const minConsoleAt =
      agg.min_console_at === null || agg.min_console_at === undefined ? null : String(agg.min_console_at);
    const minNetworkAt =
      agg.min_network_at === null || agg.min_network_at === undefined ? null : String(agg.min_network_at);
    const oldestAt =
      minConsoleAt && minNetworkAt
        ? minConsoleAt <= minNetworkAt
          ? minConsoleAt
          : minNetworkAt
        : (minConsoleAt ?? minNetworkAt);
    const minConsoleId =
      agg.min_console_id === null || agg.min_console_id === undefined ? null : Number(agg.min_console_id);
    const minNetworkId =
      agg.min_network_id === null || agg.min_network_id === undefined ? null : Number(agg.min_network_id);
    const truncatedCount = (prev?.truncated_count ?? 0) + extraTruncatedCount;
    const nextLastPruneAt = lastPruneAt ?? prev?.last_prune_at ?? null;
    const nextPrunedConsole = Math.max(prev?.pruned_console_up_to_id ?? 0, prunedConsoleUpToId);
    const nextPrunedNetwork = Math.max(prev?.pruned_network_up_to_id ?? 0, prunedNetworkUpToId);

    stmts.upsertEnvStats.run(
      envId,
      rowCount,
      totalBytes,
      oldestAt,
      truncatedCount,
      nextLastPruneAt,
      minConsoleId,
      minNetworkId,
      nextPrunedConsole,
      nextPrunedNetwork,
    );

    return {
      row_count: rowCount,
      total_bytes: totalBytes,
      oldest_at: oldestAt,
      truncated_count: truncatedCount,
      last_prune_at: nextLastPruneAt,
      min_console_id: minConsoleId,
      min_network_id: minNetworkId,
      pruned_console_up_to_id: nextPrunedConsole,
      pruned_network_up_to_id: nextPrunedNetwork,
    };
  }

  #pruneTabOverflow(
    stmts: PreparedStatements,
    table: 'console_entries' | 'network_entries',
    tabId: string,
    nowIso: string,
    touchedEnvs: Set<string>,
  ): number {
    const selectOverflow =
      table === 'console_entries' ? stmts.selectConsoleTabOverflow : stmts.selectNetworkTabOverflow;
    const rows = selectOverflow.all(tabId, tabId, TELEMETRY_LIMITS.perActiveTabLimit) as Array<{
      id: number;
      env_id: string;
      byte_len: number;
    }>;
    if (rows.length === 0) return 0;

    const perEnv = new Map<string, PrunedTableDelta>();
    const ids: number[] = [];
    for (const row of rows) {
      const id = Number(row.id);
      const envId = String(row.env_id);
      const byteLen = Number(row.byte_len ?? 0);
      ids.push(id);
      touchedEnvs.add(envId);
      const cur = perEnv.get(envId) ?? { count: 0, bytes: 0, maxId: 0 };
      cur.count += 1;
      cur.bytes += byteLen;
      if (id > cur.maxId) cur.maxId = id;
      perEnv.set(envId, cur);
    }

    this.#deleteByIds(table, ids);
    for (const [envId, delta] of perEnv) {
      this.#rebuildEnvStatsRow(
        stmts,
        envId,
        delta.count,
        nowIso,
        table === 'console_entries' ? delta.maxId : 0,
        table === 'network_entries' ? delta.maxId : 0,
      );
    }
    return ids.length;
  }

  #pruneEnvInTx(stmts: PreparedStatements, envId: string, nowMs: number, nowIso: string): number {
    const cutoffIso = new Date(nowMs - RETENTION_MS).toISOString();
    let evictedCount = 0;
    let maxConsoleEvicted = 0;
    let maxNetworkEvicted = 0;

    // ① 按 7 天保留期清理过期记录（命中 (env_id, at, id) 复合索引）
    const expiredConsole = stmts.selectExpiredConsoleAgg.get(envId, cutoffIso) as Record<string, unknown>;
    const expConsoleCount = Number(expiredConsole.cnt ?? 0);
    if (expConsoleCount > 0) {
      stmts.deleteExpiredConsole.run(envId, cutoffIso);
      evictedCount += expConsoleCount;
      maxConsoleEvicted = Math.max(maxConsoleEvicted, Number(expiredConsole.max_id ?? 0));
    }

    const expiredNetwork = stmts.selectExpiredNetworkAgg.get(envId, cutoffIso) as Record<string, unknown>;
    const expNetworkCount = Number(expiredNetwork.cnt ?? 0);
    if (expNetworkCount > 0) {
      stmts.deleteExpiredNetwork.run(envId, cutoffIso);
      evictedCount += expNetworkCount;
      maxNetworkEvicted = Math.max(maxNetworkEvicted, Number(expiredNetwork.max_id ?? 0));
    }

    let stats =
      evictedCount > 0
        ? this.#rebuildEnvStatsRow(stmts, envId, evictedCount, nowIso, maxConsoleEvicted, maxNetworkEvicted)
        : (this.#readStatsRow(stmts, envId) ?? this.#rebuildEnvStatsRow(stmts, envId));

    // ② 若总行数 > 6,000 或总逻辑字节 > 16 MiB，按 (at ASC, id ASC) 跨表淘汰最旧记录
    let budgetEvicted = 0;
    while (stats.row_count > TELEMETRY_LIMITS.perEnvMaxRows || stats.total_bytes > TELEMETRY_LIMITS.perEnvMaxBytes) {
      const consoleCandidates = stmts.selectOldestConsole.all(envId, EVICT_CHUNK_SIZE) as unknown as CandidateRow[];
      const networkCandidates = stmts.selectOldestNetwork.all(envId, EVICT_CHUNK_SIZE) as unknown as CandidateRow[];
      if (consoleCandidates.length === 0 && networkCandidates.length === 0) break;

      const consoleIds: number[] = [];
      const networkIds: number[] = [];
      let ci = 0;
      let ni = 0;
      let rowCount = stats.row_count;
      let totalBytes = stats.total_bytes;

      while (
        (rowCount > TELEMETRY_LIMITS.perEnvMaxRows || totalBytes > TELEMETRY_LIMITS.perEnvMaxBytes) &&
        (ci < consoleCandidates.length || ni < networkCandidates.length) &&
        !(ci >= consoleCandidates.length && consoleCandidates.length === EVICT_CHUNK_SIZE) &&
        !(ni >= networkCandidates.length && networkCandidates.length === EVICT_CHUNK_SIZE)
      ) {
        const c = ci < consoleCandidates.length ? consoleCandidates[ci]! : undefined;
        const n = ni < networkCandidates.length ? networkCandidates[ni]! : undefined;
        const pickConsole =
          c !== undefined && (n === undefined || c.at < n.at || (c.at === n.at && Number(c.id) <= Number(n.id)));

        if (pickConsole) {
          const id = Number(c!.id);
          consoleIds.push(id);
          if (id > maxConsoleEvicted) maxConsoleEvicted = id;
          totalBytes = Math.max(0, totalBytes - Number(c!.byte_len ?? 0));
          ci += 1;
        } else {
          const id = Number(n!.id);
          networkIds.push(id);
          if (id > maxNetworkEvicted) maxNetworkEvicted = id;
          totalBytes = Math.max(0, totalBytes - Number(n!.byte_len ?? 0));
          ni += 1;
        }
        rowCount = Math.max(0, rowCount - 1);
      }

      if (consoleIds.length === 0 && networkIds.length === 0) break;
      this.#deleteByIds('console_entries', consoleIds);
      this.#deleteByIds('network_entries', networkIds);
      const stepDeleted = consoleIds.length + networkIds.length;
      budgetEvicted += stepDeleted;
      evictedCount += stepDeleted;
      stats = {
        ...stats,
        row_count: rowCount,
        total_bytes: totalBytes,
      };
    }

    if (budgetEvicted > 0) {
      this.#rebuildEnvStatsRow(stmts, envId, budgetEvicted, nowIso, maxConsoleEvicted, maxNetworkEvicted);
    }

    return evictedCount;
  }

  #deleteByIds(table: 'console_entries' | 'network_entries', ids: number[]): void {
    if (ids.length === 0) return;
    for (let offset = 0; offset < ids.length; offset += DELETE_ID_BATCH_SIZE) {
      const slice = ids.slice(offset, offset + DELETE_ID_BATCH_SIZE);
      const placeholders = slice.map(() => '?').join(',');
      this.#db.prepare(`DELETE FROM ${table} WHERE id IN (${placeholders})`).run(...slice);
    }
  }

  #reclaimStorageBestEffort(): void {
    try {
      this.#db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`);
      this.#db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    } catch {
      // 物理页回收属尽力而为优化，不影响遥测与业务可用性
    }
  }

  #formatEnvStats(envId: string, row: EnvStatsRow | null): TelemetryEnvStats {
    return {
      envId,
      rowCount: row?.row_count ?? 0,
      totalBytes: row?.total_bytes ?? 0,
      oldestAt: row?.oldest_at ?? null,
      truncatedCount: row?.truncated_count ?? 0,
      lastPruneAt: row?.last_prune_at ?? null,
      backfillPending: this.#backfillPending,
      limits: TELEMETRY_LIMITS,
      health: this.health(),
    };
  }

  #emptyEnvStats(envId: string): TelemetryEnvStats {
    return this.#formatEnvStats(envId, null);
  }

  #writeConsole(envId: string, entry: ConsoleEntry): void {
    if (this.#circuitOpen) {
      this.#droppedWrites += 1;
      return;
    }
    if (this.#pendingConsole.length >= MAX_PENDING_QUEUE_HARD_CAP) {
      this.#droppedWrites += 1;
      return;
    }
    const level = truncateUtf8(entry.level, MAX_META_FIELD_BYTES);
    const sanitizedMessage = redactInlineCredentials(entry.message);
    const message = truncateUtf8(sanitizedMessage, MAX_FIELD_BYTES);
    const sanitizedSource = shortSource(redactInlineCredentials(entry.source));
    const source = truncateUtf8(sanitizedSource, MAX_META_FIELD_BYTES);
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
    if (this.#circuitOpen) {
      this.#droppedWrites += 1;
      return;
    }
    if (this.#pendingNetwork.length >= MAX_PENDING_QUEUE_HARD_CAP) {
      this.#droppedWrites += 1;
      return;
    }
    const method = truncateUtf8(entry.method, MAX_META_FIELD_BYTES);
    const sanitizedUrl = redactInlineCredentials(entry.url);
    const url = truncateUtf8(sanitizedUrl, MAX_FIELD_BYTES);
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

function clampQueryLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return TELEMETRY_LIMITS.perQueryLimit;
  return Math.max(1, Math.min(TELEMETRY_LIMITS.perQueryLimit, Math.floor(limit)));
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function consoleByteLen(level: string, message: string, source: string, at: string, tabId: string): number {
  return utf8Bytes(level) + utf8Bytes(message) + utf8Bytes(source) + utf8Bytes(at) + utf8Bytes(tabId);
}

function networkByteLen(
  method: string,
  url: string,
  resourceType: string,
  error: string,
  at: string,
  tabId: string,
): number {
  return (
    utf8Bytes(method) + utf8Bytes(url) + utf8Bytes(resourceType) + utf8Bytes(error) + utf8Bytes(at) + utf8Bytes(tabId)
  );
}

function sliceUtf8Complete(buf: Buffer, maxLen: number): string {
  if (buf.length <= maxLen) return buf.toString('utf8');
  let end = maxLen;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

function truncateUtf8(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) return input;
  if (maxBytes <= TRUNCATED_SUFFIX_BUF.length) {
    return sliceUtf8Complete(TRUNCATED_SUFFIX_BUF, maxBytes);
  }
  return `${sliceUtf8Complete(buf, maxBytes - TRUNCATED_SUFFIX_BUF.length)}${TRUNCATED_SUFFIX}`;
}

function redactInlineCredentials(text: string): string {
  if (!text || (!text.includes('://') && !text.includes('?'))) return text;
  if (!/\s/.test(text)) {
    const direct = redactUrl(text);
    if (direct !== text) return direct;
    return text.replace(USERINFO_URL_RE, '$1[REDACTED]@');
  }
  return text.replace(INLINE_URL_RE, (match) => {
    const redacted = redactUrl(match);
    if (redacted !== match) return redacted;
    return match.replace(USERINFO_URL_RE, '$1[REDACTED]@');
  });
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const rec = error as { code?: unknown; errcode?: unknown; message?: unknown; name?: unknown };
    const message = typeof rec.message === 'string' ? rec.message : '';
    const sqliteMatch = message.match(KNOWN_SQLITE_CODE_RE);
    if (sqliteMatch) return sqliteMatch[0];
    if (/readonly/i.test(message)) return 'SQLITE_READONLY';
    if (/disk is full|no space left/i.test(message)) return 'SQLITE_FULL';
    if (/busy|locked/i.test(message)) return 'SQLITE_BUSY';
    if (/corrupt/i.test(message)) return 'SQLITE_CORRUPT';
    if (typeof rec.code === 'string' && rec.code) return rec.code;
    if (typeof rec.errcode === 'number') return `SQLITE_${rec.errcode}`;
    if (typeof rec.name === 'string' && rec.name) return rec.name;
  }
  return 'SQLITE_WRITE_ERROR';
}

function toConsoleEntry(row: Record<string, unknown>): ConsoleEntry {
  return {
    id: Number(row.id),
    level: String(row.level),
    message: String(row.message),
    line: Number(row.line ?? 0),
    source: String(row.source ?? ''),
    at: String(row.at),
    tabId: String(row.tab_id),
  };
}

function toNetworkEntry(row: Record<string, unknown>): NetworkEntry {
  return {
    id: Number(row.id),
    method: String(row.method),
    url: String(row.url),
    status: Number(row.status ?? 0),
    resourceType: String(row.resource_type ?? ''),
    at: String(row.at),
    tabId: String(row.tab_id),
    ...(row.error ? { error: String(row.error) } : {}),
  };
}

function normalizeLevel(level: string): string {
  if (level === '0' || /verbose|debug/i.test(level)) return 'debug';
  if (level === '1' || /info|log/i.test(level)) return 'info';
  if (level === '2' || /warn/i.test(level)) return 'warn';
  if (level === '3' || /error/i.test(level)) return 'error';
  return level || 'info';
}

function shortSource(source: string): string {
  if (!source) return '';
  try {
    const url = new URL(source);
    return url.pathname.split('/').pop() || url.hostname;
  } catch {
    return source.split('/').pop() ?? source;
  }
}
