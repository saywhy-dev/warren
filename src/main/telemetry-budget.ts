import type { DatabaseSync } from 'node:sqlite';
import { redactUrl } from '../shared/redact.ts';
import type { ConsoleEntry, NetworkEntry, TelemetryEnvStats, TelemetryHealthState } from '../shared/types/browser.ts';
import {
  DELETE_ID_BATCH_SIZE,
  EVICT_CHUNK_SIZE,
  INCREMENTAL_VACUUM_PAGES,
  RETENTION_MS,
  TELEMETRY_LIMITS,
  TRUNCATED_SUFFIX,
  TRUNCATED_SUFFIX_BUF,
  type CandidateRow,
  type EnvStatsRow,
  type PreparedStatements,
  type PrunedTableDelta,
} from './telemetry-schema.ts';

const INLINE_URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi;
const USERINFO_URL_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/@\s"'<>()]+)@/gi;
const KNOWN_SQLITE_CODE_RE = /SQLITE_[A-Z_]+/;

export function clampQueryLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return TELEMETRY_LIMITS.perQueryLimit;
  return Math.max(1, Math.min(TELEMETRY_LIMITS.perQueryLimit, Math.floor(limit)));
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

export function consoleByteLen(level: string, message: string, source: string, at: string, tabId: string): number {
  return utf8Bytes(level) + utf8Bytes(message) + utf8Bytes(source) + utf8Bytes(at) + utf8Bytes(tabId);
}

export function networkByteLen(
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

/** 按 UTF-8 字节封顶截断字符串，截断处补 `…[truncated]` 且绝不切断多字节字符。 */
export function truncateUtf8(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) return input;
  if (maxBytes <= TRUNCATED_SUFFIX_BUF.length) {
    return sliceUtf8Complete(TRUNCATED_SUFFIX_BUF, maxBytes);
  }
  return `${sliceUtf8Complete(buf, maxBytes - TRUNCATED_SUFFIX_BUF.length)}${TRUNCATED_SUFFIX}`;
}

/** 脱敏日志文本与错误字符串中内联出现的 URL userinfo 与敏感 query 参数。 */
export function redactInlineCredentials(text: string): string {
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

/** 提取结构化 SQLite 错误码，供熔断器健康状态与排障日志上报。 */
export function extractErrorCode(error: unknown): string {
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

export function toConsoleEntry(row: Record<string, unknown>): ConsoleEntry {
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

export function toNetworkEntry(row: Record<string, unknown>): NetworkEntry {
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

export function normalizeLevel(level: string): string {
  if (level === '0' || /verbose|debug/i.test(level)) return 'debug';
  if (level === '1' || /info|log/i.test(level)) return 'info';
  if (level === '2' || /warn/i.test(level)) return 'warn';
  if (level === '3' || /error/i.test(level)) return 'error';
  return level || 'info';
}

export function shortSource(source: string): string {
  if (!source) return '';
  if (URL.canParse(source)) {
    const url = new URL(source);
    return url.pathname.split('/').pop() || url.hostname;
  }
  return source.split('/').pop() ?? source;
}

export function formatEnvStats(
  envId: string,
  row: EnvStatsRow | null,
  health: TelemetryHealthState,
): TelemetryEnvStats {
  return {
    envId,
    rowCount: row?.row_count ?? 0,
    totalBytes: row?.total_bytes ?? 0,
    oldestAt: row?.oldest_at ?? null,
    truncatedCount: row?.truncated_count ?? 0,
    lastPruneAt: row?.last_prune_at ?? null,
    limits: TELEMETRY_LIMITS,
    health,
  };
}

export function readEnvStatsRow(stmts: PreparedStatements, envId: string): EnvStatsRow | null {
  const row = stmts.selectEnvStats.get(envId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    row_count: Number(row.row_count ?? 0),
    total_bytes: Number(row.total_bytes ?? 0),
    oldest_at: row.oldest_at === null || row.oldest_at === undefined ? null : String(row.oldest_at),
    truncated_count: Number(row.truncated_count ?? 0),
    last_prune_at: row.last_prune_at === null || row.last_prune_at === undefined ? null : String(row.last_prune_at),
    min_console_id: row.min_console_id === null || row.min_console_id === undefined ? null : Number(row.min_console_id),
    min_network_id: row.min_network_id === null || row.min_network_id === undefined ? null : Number(row.min_network_id),
    pruned_console_up_to_id: Number(row.pruned_console_up_to_id ?? 0),
    pruned_network_up_to_id: Number(row.pruned_network_up_to_id ?? 0),
  };
}

export function rebuildEnvStatsRow(
  stmts: PreparedStatements,
  envId: string,
  extraTruncatedCount = 0,
  lastPruneAt?: string | null,
  prunedConsoleUpToId = 0,
  prunedNetworkUpToId = 0,
): EnvStatsRow {
  const prev = readEnvStatsRow(stmts, envId);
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

function deleteTelemetryByIds(db: DatabaseSync, table: 'console_entries' | 'network_entries', ids: number[]): void {
  if (ids.length === 0) return;
  for (let offset = 0; offset < ids.length; offset += DELETE_ID_BATCH_SIZE) {
    const slice = ids.slice(offset, offset + DELETE_ID_BATCH_SIZE);
    const placeholders = slice.map(() => '?').join(',');
    db.prepare(`DELETE FROM ${table} WHERE id IN (${placeholders})`).run(...slice);
  }
}

export function pruneTabOverflowInTx(
  db: DatabaseSync,
  stmts: PreparedStatements,
  table: 'console_entries' | 'network_entries',
  tabId: string,
  nowIso: string,
  touchedEnvs: Set<string>,
): number {
  const selectOverflow = table === 'console_entries' ? stmts.selectConsoleTabOverflow : stmts.selectNetworkTabOverflow;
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

  deleteTelemetryByIds(db, table, ids);
  for (const [envId, delta] of perEnv) {
    rebuildEnvStatsRow(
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

function pickCrossTableEvictionChunk(
  stats: EnvStatsRow,
  consoleCandidates: CandidateRow[],
  networkCandidates: CandidateRow[],
): {
  consoleIds: number[];
  networkIds: number[];
  maxConsoleId: number;
  maxNetworkId: number;
  rowCount: number;
  totalBytes: number;
} {
  const consoleIds: number[] = [];
  const networkIds: number[] = [];
  let ci = 0;
  let ni = 0;
  let rowCount = stats.row_count;
  let totalBytes = stats.total_bytes;
  let maxConsoleId = 0;
  let maxNetworkId = 0;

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
      if (id > maxConsoleId) maxConsoleId = id;
      totalBytes = Math.max(0, totalBytes - Number(c!.byte_len ?? 0));
      ci += 1;
    } else {
      const id = Number(n!.id);
      networkIds.push(id);
      if (id > maxNetworkId) maxNetworkId = id;
      totalBytes = Math.max(0, totalBytes - Number(n!.byte_len ?? 0));
      ni += 1;
    }
    rowCount = Math.max(0, rowCount - 1);
  }

  return { consoleIds, networkIds, maxConsoleId, maxNetworkId, rowCount, totalBytes };
}

/** 在当前事务内对单环境执行 7 天过期清理与 6,000 行 / 16 MiB 跨表水位淘汰。 */
export function pruneEnvInTx(
  db: DatabaseSync,
  stmts: PreparedStatements,
  envId: string,
  nowMs: number,
  nowIso: string,
): number {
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
      ? rebuildEnvStatsRow(stmts, envId, evictedCount, nowIso, maxConsoleEvicted, maxNetworkEvicted)
      : (readEnvStatsRow(stmts, envId) ?? rebuildEnvStatsRow(stmts, envId));

  // ② 若总行数 > 6,000 或总逻辑字节 > 16 MiB，按 (at ASC, id ASC) 跨表淘汰最旧记录
  let budgetEvicted = 0;
  while (stats.row_count > TELEMETRY_LIMITS.perEnvMaxRows || stats.total_bytes > TELEMETRY_LIMITS.perEnvMaxBytes) {
    const consoleCandidates = stmts.selectOldestConsole.all(envId, EVICT_CHUNK_SIZE) as unknown as CandidateRow[];
    const networkCandidates = stmts.selectOldestNetwork.all(envId, EVICT_CHUNK_SIZE) as unknown as CandidateRow[];
    if (consoleCandidates.length === 0 && networkCandidates.length === 0) break;

    const picked = pickCrossTableEvictionChunk(stats, consoleCandidates, networkCandidates);
    if (picked.consoleIds.length === 0 && picked.networkIds.length === 0) break;

    maxConsoleEvicted = Math.max(maxConsoleEvicted, picked.maxConsoleId);
    maxNetworkEvicted = Math.max(maxNetworkEvicted, picked.maxNetworkId);
    deleteTelemetryByIds(db, 'console_entries', picked.consoleIds);
    deleteTelemetryByIds(db, 'network_entries', picked.networkIds);
    const stepDeleted = picked.consoleIds.length + picked.networkIds.length;
    budgetEvicted += stepDeleted;
    evictedCount += stepDeleted;
    stats = {
      ...stats,
      row_count: picked.rowCount,
      total_bytes: picked.totalBytes,
    };
  }

  if (budgetEvicted > 0) {
    rebuildEnvStatsRow(stmts, envId, budgetEvicted, nowIso, maxConsoleEvicted, maxNetworkEvicted);
  }

  return evictedCount;
}

/** 物理空闲页与 WAL 回收（尽力而为优化，不影响遥测与业务可用性）。 */
export function reclaimStorageBestEffort(db: DatabaseSync): void {
  try {
    db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`);
    db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  } catch (error) {
    console.warn('[telemetry] 物理空闲页回收失败:', extractErrorCode(error));
  }
}
