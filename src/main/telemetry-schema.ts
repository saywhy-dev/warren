import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { TelemetryQuotaLimits } from '../shared/types/browser.ts';

export interface NavigationErrorRecord {
  url: string;
  error: string;
  at: string;
}

export interface TelemetryOptions {
  /** 可注入时钟（epoch ms），便于受控时钟与 7 天保留期单测。默认 `Date.now`。 */
  now?: () => number;
  /** 是否启动每小时静默环境过期清扫定时器。默认 `true`。 */
  autoBackgroundSweep?: boolean;
}

/** 四级遥测配额单源常量：单次查询 300 / 单活跃标签 300 / 单环境 6,000 行 & 16 MiB & 7 天。 */
export const TELEMETRY_LIMITS: TelemetryQuotaLimits = Object.freeze({
  perQueryLimit: 300,
  perActiveTabLimit: 300,
  perEnvMaxRows: 6_000,
  perEnvMaxBytes: 16 * 1024 * 1024,
  retentionDays: 7,
});

export const RETENTION_MS = TELEMETRY_LIMITS.retentionDays * 86_400_000;

/** 攒够这么多条才按单活跃标签做一次 300 条裁剪。 */
export const PRUNE_EVERY = 50;

/** 批量落盘阈值：单页并发加载 50-150 个资源时合并进同一事务，避免主线程 I/O 抖动。 */
export const FLUSH_BATCH_SIZE = 50;
export const FLUSH_INTERVAL_MS = 250;

/** 单字段 UTF-8 字节封顶（<= 8192 bytes），截断处补 `…[truncated]` 且绝不切断多字节字符。 */
export const MAX_FIELD_BYTES = 8192;
export const MAX_META_FIELD_BYTES = 512;
export const TRUNCATED_SUFFIX = '…[truncated]';
export const TRUNCATED_SUFFIX_BUF = Buffer.from(TRUNCATED_SUFFIX, 'utf8');

/** 静默环境后台过期清扫周期（1 小时）。 */
export const HOURLY_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
export const SWEEP_MAX_ENVS_PER_RUN = 50;

/** 跨表水位淘汰单轮候选块大小与 SQLite IN 绑定参数块上限。 */
export const EVICT_CHUNK_SIZE = 500;
export const DELETE_ID_BATCH_SIZE = 500;

/** 物理空闲页与 WAL 回收触发阈值（单次 flush 累计淘汰行数达到后执行）。 */
export const VACUUM_DELETE_THRESHOLD = 200;
export const INCREMENTAL_VACUUM_PAGES = 256;

/** 熔断未打开时的内存待刷队列硬上限，防止异常高频写入造成 OOM。 */
export const MAX_PENDING_QUEUE_HARD_CAP = 2_000;

/** 超过此毫秒仍未结束的在途请求视为长轮询/流式请求，不再阻塞 networkidle。 */
export const STALE_INFLIGHT_MS = 1500;

/** 不计入 networkidle 在途计数的非页面就绪类资源。 */
export const IGNORED_INFLIGHT_TYPES = new Set(['webSocket', 'media', 'ping', 'cspReport', 'other']);

export interface PendingConsoleRow {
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

export interface PendingNetworkRow {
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

export interface EnvStatsRow {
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

export interface PrunedTableDelta {
  count: number;
  bytes: number;
  maxId: number;
}

export interface CandidateRow {
  id: number;
  at: string;
  byte_len: number;
}

export interface PreparedStatements {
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
  selectExpiredStatsEnvs: StatementSync;
}

/** 预编译遥测 SQLite 全套读写与预算裁剪语句。 */
export function prepareTelemetryStatements(db: DatabaseSync): PreparedStatements {
  return {
    insertConsole: db.prepare(
      'INSERT INTO console_entries (env_id, tab_id, at, level, message, line, source, byte_len) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    insertNetwork: db.prepare(
      'INSERT INTO network_entries (env_id, tab_id, at, method, url, status, resource_type, error, byte_len) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    selectConsoleTabOverflow: db.prepare(
      `SELECT id, env_id, byte_len FROM console_entries
       WHERE tab_id = ? AND id NOT IN (
         SELECT id FROM console_entries WHERE tab_id = ? ORDER BY id DESC LIMIT ?
       )`,
    ),
    selectNetworkTabOverflow: db.prepare(
      `SELECT id, env_id, byte_len FROM network_entries
       WHERE tab_id = ? AND id NOT IN (
         SELECT id FROM network_entries WHERE tab_id = ? ORDER BY id DESC LIMIT ?
       )`,
    ),
    selectExpiredConsoleAgg: db.prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_len), 0) AS bytes, COALESCE(MAX(id), 0) AS max_id FROM console_entries WHERE env_id = ? AND at < ?',
    ),
    deleteExpiredConsole: db.prepare('DELETE FROM console_entries WHERE env_id = ? AND at < ?'),
    selectExpiredNetworkAgg: db.prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_len), 0) AS bytes, COALESCE(MAX(id), 0) AS max_id FROM network_entries WHERE env_id = ? AND at < ?',
    ),
    deleteExpiredNetwork: db.prepare('DELETE FROM network_entries WHERE env_id = ? AND at < ?'),
    selectOldestConsole: db.prepare(
      'SELECT id, at, byte_len FROM console_entries WHERE env_id = ? ORDER BY at ASC, id ASC LIMIT ?',
    ),
    selectOldestNetwork: db.prepare(
      'SELECT id, at, byte_len FROM network_entries WHERE env_id = ? ORDER BY at ASC, id ASC LIMIT ?',
    ),
    selectConsole: db.prepare(
      `SELECT id, at, level, message, line, source, tab_id FROM console_entries
       WHERE env_id = ? ORDER BY id DESC LIMIT ?`,
    ),
    selectNetwork: db.prepare(
      `SELECT id, at, method, url, status, resource_type, error, tab_id FROM network_entries
       WHERE env_id = ? ORDER BY id DESC LIMIT ?`,
    ),
    selectConsoleSince: db.prepare(
      `SELECT id, at, level, message, line, source, tab_id FROM console_entries
       WHERE env_id = ? AND id > ? ORDER BY id ASC LIMIT ?`,
    ),
    selectNetworkSince: db.prepare(
      `SELECT id, at, method, url, status, resource_type, error, tab_id FROM network_entries
       WHERE env_id = ? AND id > ? ORDER BY id ASC LIMIT ?`,
    ),
    selectEnvStats: db.prepare(
      `SELECT row_count, total_bytes, oldest_at, truncated_count, last_prune_at,
              min_console_id, min_network_id, pruned_console_up_to_id, pruned_network_up_to_id
       FROM telemetry_env_stats WHERE env_id = ?`,
    ),
    upsertEnvStats: db.prepare(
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
    selectEnvAggregates: db.prepare(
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
    deleteEnvConsole: db.prepare('DELETE FROM console_entries WHERE env_id = ?'),
    deleteEnvNetwork: db.prepare('DELETE FROM network_entries WHERE env_id = ?'),
    deleteEnvStats: db.prepare('DELETE FROM telemetry_env_stats WHERE env_id = ?'),
    selectExpiredStatsEnvs: db.prepare(
      'SELECT env_id FROM telemetry_env_stats WHERE oldest_at IS NOT NULL AND oldest_at < ? LIMIT ?',
    ),
  };
}
