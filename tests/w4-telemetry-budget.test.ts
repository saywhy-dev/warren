import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Session, WebContents } from 'electron';
import { closeDatabases, openDatabase } from '../src/main/db.ts';
import { TELEMETRY_LIMITS, Telemetry } from '../src/main/telemetry.ts';

function makeFakeWebContents(id: number): WebContents & EventEmitter {
  const emitter = new EventEmitter();
  return Object.assign(emitter, { id }) as unknown as WebContents & EventEmitter;
}

interface FakeSessionHarness {
  session: Session;
  emitCompleted: (details: {
    id: number;
    webContentsId: number;
    method: string;
    url: string;
    statusCode: number;
    resourceType: string;
  }) => void;
  emitError: (details: {
    id: number;
    webContentsId: number;
    method: string;
    url: string;
    resourceType: string;
    error: string;
  }) => void;
}

function makeFakeSession(): FakeSessionHarness {
  let onCompleted: ((details: unknown) => void) | null = null;
  let onError: ((details: unknown) => void) | null = null;

  const session = {
    webRequest: {
      onBeforeRequest: (
        _filter: unknown,
        listener?: ((details: unknown, cb: (res: object) => void) => void) | null,
      ) => {
        void listener;
      },
      onCompleted: (_filterOrNull: unknown, listener?: (details: unknown) => void) => {
        onCompleted =
          typeof _filterOrNull === 'function' ? (_filterOrNull as (details: unknown) => void) : (listener ?? null);
      },
      onErrorOccurred: (_filterOrNull: unknown, listener?: (details: unknown) => void) => {
        onError =
          typeof _filterOrNull === 'function' ? (_filterOrNull as (details: unknown) => void) : (listener ?? null);
      },
    },
  } as unknown as Session;

  return {
    session,
    emitCompleted: (details) => onCompleted?.(details),
    emitError: (details) => onError?.(details),
  };
}

function fileSizeOrZero(filePath: string): number {
  return existsSync(filePath) ? statSync(filePath).size : 0;
}

function envDbTotals(db: DatabaseSync, envId: string): { rows: number; bytes: number; maxFieldBytes: number } {
  const c = db
    .prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_len), 0) AS bytes, COALESCE(MAX(length(CAST(message AS BLOB))), 0) AS max_msg, COALESCE(MAX(length(CAST(source AS BLOB))), 0) AS max_src FROM console_entries WHERE env_id = ?',
    )
    .get(envId) as Record<string, number>;
  const n = db
    .prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_len), 0) AS bytes, COALESCE(MAX(length(CAST(url AS BLOB))), 0) AS max_url, COALESCE(MAX(length(CAST(error AS BLOB))), 0) AS max_err FROM network_entries WHERE env_id = ?',
    )
    .get(envId) as Record<string, number>;
  return {
    rows: Number(c.cnt) + Number(n.cnt),
    bytes: Number(c.bytes) + Number(n.bytes),
    maxFieldBytes: Math.max(Number(c.max_msg), Number(c.max_src), Number(n.max_url), Number(n.max_err)),
  };
}

test('F20 配额总预算：1,200 短命 tab / >30,000 条 / >40 MiB / 跨重启 / 7 天 TTL / 脱敏 / 清理与防复活', (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-w4-telemetry-stress-'));
  const dbPath = path.join(tmpDir, 'warren.db');

  let clockMs = Date.parse('2026-12-01T00:00:00.000Z');
  const now = () => clockMs;

  // 超过 16 KiB 的多字节混合载荷（中文 + emoji），验证按 UTF-8 截断不切碎多字节字符
  const hugeMessageBase = '中🚀'.repeat(2_800); // ~19,600 bytes UTF-8
  const rawPayloadBytes = { total: 0, count: 0 };

  try {
    let db = openDatabase(dbPath);
    let telemetry = new Telemetry(db, { now, autoBackgroundSweep: false });
    const sesA = makeFakeSession();
    const sesB = makeFakeSession();
    telemetry.attachSession(sesA.session);
    telemetry.attachSession(sesB.session);

    // 邻环境 B 写入少量对照数据
    const wcB = makeFakeWebContents(999_001);
    telemetry.attachTab('B', 'tab-b-1', wcB);
    wcB.emit('console-message', {}, 'info', 'neighbor-b-ok', 10, 'https://b.test/app.js');
    sesB.emitCompleted({
      id: 1,
      webContentsId: 999_001,
      method: 'GET',
      url: 'https://b.test/health',
      statusCode: 200,
      resourceType: 'xhr',
    });
    telemetry.flush();

    const firstConsoleIdB = telemetry.consolePage('B', { sinceId: 0 }).entries[0]?.id ?? 0;
    assert.ok(firstConsoleIdB > 0);

    // ── 第一阶段：1,200 个短命 tab，连续写入 > 30,000 条 / > 40 MiB ──
    let firstConsoleIdA = 0;
    let firstNetworkIdA = 0;
    const perTabEvents = 26; // 1200 * 26 = 31,200 条原始事件

    for (let t = 0; t < 1_200; t += 1) {
      const tabId = `short-tab-${t}`;
      const wcId = 10_000 + t;
      const wc = makeFakeWebContents(wcId);
      telemetry.attachTab('A', tabId, wc);

      for (let e = 0; e < perTabEvents; e += 1) {
        clockMs += 100; // 全部处于当前 7 天窗口内
        if (e % 2 === 0) {
          const msg =
            t % 5 === 0 && e === 0
              ? `https://alice:s3cret-pass@secret.test/v1?token=tok-${t} ${hugeMessageBase}`
              : `tab=${t} ev=${e} ${'x'.repeat(1_600)}`;
          const src =
            t % 10 === 0 && e === 0 ? `https://bob:bob-secret@cdn.test/bundle-${t}.js` : `https://a.test/tab-${t}.js`;
          rawPayloadBytes.total += Buffer.byteLength(msg, 'utf8') + Buffer.byteLength(src, 'utf8');
          rawPayloadBytes.count += 1;
          wc.emit('console-message', {}, 'warn', msg, e + 1, src);
        } else if (e === 1) {
          const errMsg = `connect failed https://carol:carol-secret@proxy.test:8443/path`;
          rawPayloadBytes.total += Buffer.byteLength(errMsg, 'utf8');
          rawPayloadBytes.count += 1;
          sesA.emitError({
            id: t * 100 + e,
            webContentsId: wcId,
            method: 'POST',
            url: `https://alice:s3cret-pass@api.test/u/${t}?api_key=key-${t}`,
            resourceType: 'xhr',
            error: errMsg,
          });
        } else {
          const url = `https://api.test/data/${t}/${e}?token=net-tok-${t}&pad=${'p'.repeat(1_400)}`;
          rawPayloadBytes.total += Buffer.byteLength(url, 'utf8');
          rawPayloadBytes.count += 1;
          sesA.emitCompleted({
            id: t * 100 + e,
            webContentsId: wcId,
            method: 'GET',
            url,
            statusCode: 200,
            resourceType: 'xhr',
          });
        }
      }

      if (t === 0) {
        telemetry.flush();
        firstConsoleIdA = telemetry.consolePage('A', { sinceId: 0 }).entries[0]?.id ?? 0;
        firstNetworkIdA = telemetry.networkPage('A', { sinceId: 0 }).entries[0]?.id ?? 0;
        assert.ok(firstConsoleIdA > 0 && firstNetworkIdA > 0);
      }

      telemetry.detachTab(tabId);

      // 每 100 个短命标签校验一次实时不变量
      if ((t + 1) % 100 === 0) {
        telemetry.flush();
        const totals = envDbTotals(db, 'A');
        assert.ok(totals.rows <= TELEMETRY_LIMITS.perEnvMaxRows, `第 ${t + 1} 个标签后 A 行数超标: ${totals.rows}`);
        assert.ok(totals.bytes <= TELEMETRY_LIMITS.perEnvMaxBytes, `第 ${t + 1} 个标签后 A 字节超标: ${totals.bytes}`);
        assert.ok(totals.maxFieldBytes <= 8_192, `单字段超 8192 bytes: ${totals.maxFieldBytes}`);
      }
    }

    assert.ok(rawPayloadBytes.count >= 30_000, `原始事件数应 > 30,000，实际 ${rawPayloadBytes.count}`);
    assert.ok(rawPayloadBytes.total > 40 * 1024 * 1024, `原始字节应 > 40 MiB，实际 ${rawPayloadBytes.total}`);

    telemetry.flush();
    const afterStressDb = envDbTotals(db, 'A');
    const afterStressStats = telemetry.telemetryStats('A');
    assert.ok(afterStressStats.rowCount <= TELEMETRY_LIMITS.perEnvMaxRows);
    assert.ok(afterStressStats.totalBytes <= TELEMETRY_LIMITS.perEnvMaxBytes);
    assert.equal(afterStressStats.rowCount, afterStressDb.rows);
    assert.equal(afterStressStats.totalBytes, afterStressDb.bytes);
    assert.ok(afterStressStats.truncatedCount > 0);
    assert.ok(afterStressStats.lastPruneAt !== null);

    // 校验凭据脱敏与 UTF-8 截断完整性
    const latestConsolePage = telemetry.consolePage('A');
    const latestNetworkPage = telemetry.networkPage('A');
    for (const row of latestConsolePage.entries) {
      assert.equal(row.message.includes('s3cret-pass'), false, 'console message 不得残留密码');
      assert.equal(row.message.includes('tok-'), false, 'console message 不得残留 query token');
      assert.equal(row.source.includes('bob-secret'), false, 'console source 不得残留密码');
      assert.equal(row.message.includes('\uFFFD'), false, 'UTF-8 截断不得产生替换字符');
      assert.ok(Buffer.byteLength(row.message, 'utf8') <= 8_192);
    }
    const truncatedSamples = latestConsolePage.entries.filter((row) => row.message.endsWith('…[truncated]'));
    assert.ok(truncatedSamples.length > 0, '超长消息应带 …[truncated] 尾标');
    for (const row of latestNetworkPage.entries) {
      assert.equal(row.url.includes('s3cret-pass'), false, 'network url 不得残留 user:pass');
      assert.equal(row.url.includes('net-tok-'), false, 'network url 不得残留 token 参数');
      assert.equal(row.url.includes('key-'), false, 'network url 不得残留 api_key 参数');
      assert.equal((row.error ?? '').includes('carol-secret'), false, 'network error 不得残留凭据');
      assert.ok(Buffer.byteLength(row.url, 'utf8') <= 8_192);
    }

    // 校验 historyTruncated 游标精准度
    assert.equal(telemetry.consolePage('A', { sinceId: firstConsoleIdA }).historyTruncated, true);
    assert.equal(telemetry.networkPage('A', { sinceId: firstNetworkIdA }).historyTruncated, true);
    const tailConsoleId = latestConsolePage.entries.at(-1)?.id ?? 0;
    const tailNetworkId = latestNetworkPage.entries.at(-1)?.id ?? 0;
    assert.equal(telemetry.consolePage('A', { sinceId: tailConsoleId }).historyTruncated, false);
    assert.equal(telemetry.networkPage('A', { sinceId: tailNetworkId }).historyTruncated, false);

    // 邻环境 B 从未裁剪，即使其 ID 大于其他行也不误报 historyTruncated
    assert.equal(telemetry.consolePage('B', { sinceId: 0 }).historyTruncated, false);
    assert.equal(telemetry.networkPage('B', { sinceId: 0 }).historyTruncated, false);

    // 模拟停机 forgetEnv('A') 后历史仍可查
    telemetry.forgetEnv('A');
    assert.ok(telemetry.consoleEntries('A').length > 0);
    assert.ok(telemetry.networkEntries('A').length > 0);

    // ── 第 1 次关库重开 ──
    telemetry.dispose();
    closeDatabases();
    db = openDatabase(dbPath);
    telemetry = new Telemetry(db, { now, autoBackgroundSweep: false });

    const reopenedStats1 = telemetry.telemetryStats('A');
    assert.equal(reopenedStats1.rowCount, afterStressDb.rows);
    assert.equal(reopenedStats1.totalBytes, afterStressDb.bytes);
    assert.ok(reopenedStats1.truncatedCount > 0);

    // 报告并断言物理 .db + .db-wal 体积受控（显著低于原始 >40 MiB 写入）
    const dbBytes = fileSizeOrZero(dbPath);
    const walBytes = fileSizeOrZero(`${dbPath}-wal`);
    t.diagnostic(
      `raw=${rawPayloadBytes.count} rows / ${rawPayloadBytes.total} B | retained=${afterStressStats.rowCount} rows / ${afterStressStats.totalBytes} B | truncated=${afterStressStats.truncatedCount} | db=${dbBytes} B | wal=${walBytes} B`,
    );
    assert.ok(
      dbBytes + walBytes < 36 * 1024 * 1024,
      `物理 DB+WAL 文件过大: db=${dbBytes} wal=${walBytes} total=${dbBytes + walBytes}`,
    );

    // ── 第 2 次关库重开 + 受控时钟推进跨过 7 天 TTL 边界 ──
    telemetry.dispose();
    closeDatabases();
    db = openDatabase(dbPath);
    clockMs += 7 * 86_400_000 + 60_000;
    telemetry = new Telemetry(db, { now, autoBackgroundSweep: false });

    // 先对静默环境做过期清扫
    const swept = telemetry.sweepExpired();
    assert.ok(swept > 0, '推进 7 天后 sweepExpired 应淘汰全部过期行');
    assert.equal(envDbTotals(db, 'A').rows, 0);
    assert.equal(envDbTotals(db, 'B').rows, 0);
    // 已读到 tailConsoleId 的游标无未读丢失 -> false；早于被淘汰尾行的游标 -> true
    assert.equal(telemetry.consolePage('A', { sinceId: tailConsoleId }).historyTruncated, false);
    assert.equal(telemetry.consolePage('A', { sinceId: tailConsoleId - 1 }).historyTruncated, true);
    assert.equal(telemetry.consolePage('A', { sinceId: 0 }).historyTruncated, true);

    // 写入新的 B 对照数据 + A 数据，验证 clearEnvTelemetry 不删环境、不影响 B 且活标签可继续记录
    const sesA2 = makeFakeSession();
    const sesB2 = makeFakeSession();
    telemetry.attachSession(sesA2.session);
    telemetry.attachSession(sesB2.session);
    const wcA2 = makeFakeWebContents(2_001);
    const wcB2 = makeFakeWebContents(2_002);
    telemetry.attachTab('A', 'tab-a-live', wcA2);
    telemetry.attachTab('B', 'tab-b-live', wcB2);

    wcA2.emit('console-message', {}, 'info', 'a-before-clear', 1, 'https://a.test/live.js');
    wcB2.emit('console-message', {}, 'info', 'b-keep', 2, 'https://b.test/live.js');
    sesB2.emitCompleted({
      id: 9,
      webContentsId: 2_002,
      method: 'GET',
      url: 'https://b.test/keep',
      statusCode: 200,
      resourceType: 'xhr',
    });
    telemetry.flush();

    // 在 clearEnvTelemetry 前向 A 写入未 flush 缓冲
    wcA2.emit('console-message', {}, 'info', 'a-pending-should-drop', 3, 'https://a.test/live.js');
    const clearedStats = telemetry.clearEnvTelemetry('A');
    assert.equal(clearedStats.rowCount, 0);
    assert.equal(clearedStats.totalBytes, 0);
    assert.equal(clearedStats.truncatedCount, 0);
    assert.equal(telemetry.consoleEntries('A').length, 0);
    assert.equal(telemetry.networkEntries('A').length, 0);
    assert.equal(telemetry.consoleEntries('B')[0]?.message, 'b-keep');
    assert.equal(telemetry.networkEntries('B').length, 1);

    // clearEnvTelemetry 后原活标签仍可继续记录新事件
    wcA2.emit('console-message', {}, 'info', 'a-after-clear-fresh', 4, 'https://a.test/live.js');
    telemetry.flush();
    assert.deepEqual(
      telemetry.consoleEntries('A').map((row) => row.message),
      ['a-after-clear-fresh'],
    );

    // 验证删 A 后立即以同名 ID 新建，绝不复活旧待刷缓冲或旧 listener 事件，且不影响 B 的未刷缓冲
    wcA2.emit('console-message', {}, 'info', 'a-stale-before-delete', 5, 'https://a.test/live.js');
    wcB2.emit('console-message', {}, 'info', 'b-pending-survives-a-clear', 5, 'https://b.test/live.js');
    telemetry.clear('A');
    // 模拟已解绑的旧 wc 残留事件（如异步回调晚到）
    wcA2.emit('console-message', {}, 'info', 'a-zombie-listener', 6, 'https://a.test/live.js');

    const wcAReborn = makeFakeWebContents(2_003);
    telemetry.attachTab('A', 'tab-a-reborn', wcAReborn);
    wcAReborn.emit('console-message', {}, 'info', 'a-reborn-only', 7, 'https://a.test/reborn.js');
    telemetry.flush();

    assert.deepEqual(
      telemetry.consoleEntries('A').map((row) => row.message),
      ['a-reborn-only'],
    );
    assert.deepEqual(
      telemetry.consoleEntries('B').map((row) => row.message),
      ['b-keep', 'b-pending-survives-a-clear'],
    );
    assert.equal(telemetry.networkEntries('B').length, 1);

    // 验证单活跃标签 300 条上限与 networkEntriesSince 向后兼容
    const wcTabCap = makeFakeWebContents(2_004);
    telemetry.attachTab('C', 'tab-c-1', wcTabCap);
    for (let i = 0; i < 400; i += 1) {
      wcTabCap.emit('console-message', {}, 'info', `c-msg-${i}`, i, 'https://c.test/app.js');
    }
    telemetry.flush();
    assert.equal(telemetry.consoleEntries('C').length, TELEMETRY_LIMITS.perActiveTabLimit);
    assert.equal(telemetry.consolePage('C', { sinceId: 0 }).historyTruncated, true);
    const sesC = makeFakeSession();
    telemetry.attachSession(sesC.session);
    sesC.emitCompleted({
      id: 1,
      webContentsId: 2_004,
      method: 'GET',
      url: 'https://c.test/1',
      statusCode: 200,
      resourceType: 'xhr',
    });
    sesC.emitCompleted({
      id: 2,
      webContentsId: 2_004,
      method: 'GET',
      url: 'https://c.test/2',
      statusCode: 201,
      resourceType: 'xhr',
    });
    const cNet1 = telemetry.networkEntriesSince('C', 0, 1);
    assert.equal(cNet1.length, 1);
    const cNet2 = telemetry.networkEntriesSince('C', cNet1[0]!.id ?? 0);
    assert.equal(cNet2.length, 1);
    assert.equal(cNet2[0]?.status, 201);
  } finally {
    closeDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F20 老库升级回填：无 byte_len / 无 telemetry_env_stats 预插 1,200 行分批断点回填准确且幂等', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-w4-telemetry-legacy-'));
  const dbPath = path.join(tmpDir, 'warren.db');

  try {
    // 构造老版本 schema（无 byte_len、无 telemetry_env_stats、无 *_env_at 索引）
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE console_entries (
        id INTEGER PRIMARY KEY,
        env_id TEXT NOT NULL,
        tab_id TEXT NOT NULL,
        at TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        line INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE network_entries (
        id INTEGER PRIMARY KEY,
        env_id TEXT NOT NULL,
        tab_id TEXT NOT NULL,
        at TEXT NOT NULL,
        method TEXT NOT NULL,
        url TEXT NOT NULL,
        status INTEGER NOT NULL,
        resource_type TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT ''
      );
    `);

    const insC = legacyDb.prepare(
      'INSERT INTO console_entries (env_id, tab_id, at, level, message, line, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insN = legacyDb.prepare(
      'INSERT INTO network_entries (env_id, tab_id, at, method, url, status, resource_type, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );

    const expectedBytes = new Map<string, number>();
    const addBytes = (envId: string, bytes: number) => {
      expectedBytes.set(envId, (expectedBytes.get(envId) ?? 0) + bytes);
    };

    legacyDb.exec('BEGIN');
    for (let i = 0; i < 600; i += 1) {
      const envId = i % 2 === 0 ? 'legacy-a' : 'legacy-b';
      const tabId = `old-tab-${i % 20}`;
      const at = new Date(Date.parse('2026-12-20T00:00:00.000Z') + i * 1000).toISOString();
      const level = 'info';
      const msg = `老日志-${i}`;
      const src = 'legacy.js';
      insC.run(envId, tabId, at, level, msg, i, src);
      addBytes(
        envId,
        Buffer.byteLength(level) +
          Buffer.byteLength(msg) +
          Buffer.byteLength(src) +
          Buffer.byteLength(at) +
          Buffer.byteLength(tabId),
      );
    }
    for (let i = 0; i < 600; i += 1) {
      const envId = i % 2 === 0 ? 'legacy-a' : 'legacy-b';
      const tabId = `old-tab-${i % 20}`;
      const at = new Date(Date.parse('2026-12-20T01:00:00.000Z') + i * 1000).toISOString();
      const method = 'GET';
      const url = `https://legacy.test/item/${i}`;
      const resourceType = 'xhr';
      const error = i % 10 === 0 ? 'net::ERR_FAILED' : '';
      insN.run(envId, tabId, at, method, url, i % 10 === 0 ? 0 : 200, resourceType, error);
      addBytes(
        envId,
        Buffer.byteLength(method) +
          Buffer.byteLength(url) +
          Buffer.byteLength(resourceType) +
          Buffer.byteLength(error) +
          Buffer.byteLength(at) +
          Buffer.byteLength(tabId),
      );
    }
    legacyDb.exec('COMMIT');
    legacyDb.close();

    // 使用新 openDatabase + Telemetry（关闭自动定时器以便确定性分步推进）
    const db = openDatabase(dbPath);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>;
    const indexNames = new Set(indexes.map((r) => r.name));
    assert.ok(indexNames.has('console_entries_env_at'), '应补齐 console_entries_env_at 复合索引');
    assert.ok(indexNames.has('network_entries_env_at'), '应补齐 network_entries_env_at 复合索引');

    const telemetry = new Telemetry(db, {
      now: () => Date.parse('2026-12-21T00:00:00.000Z'),
      autoBackgroundSweep: false,
    });
    assert.equal(telemetry.telemetryStats('legacy-a').backfillPending, true, '构造函数不得同步全表扫阻塞启动');

    const step1 = telemetry.runBackfillStep();
    assert.equal(step1.updatedRows, 500);
    assert.equal(step1.pending, true);

    const step2 = telemetry.runBackfillStep();
    assert.equal(step2.updatedRows, 500);
    assert.equal(step2.pending, true);

    const step3 = telemetry.runBackfillStep();
    assert.equal(step3.updatedRows, 200);
    assert.equal(step3.pending, false);

    const remainingZeroConsole = (
      db.prepare('SELECT COUNT(*) AS cnt FROM console_entries WHERE byte_len = 0').get() as { cnt: number }
    ).cnt;
    const remainingZeroNetwork = (
      db.prepare('SELECT COUNT(*) AS cnt FROM network_entries WHERE byte_len = 0').get() as { cnt: number }
    ).cnt;
    assert.equal(Number(remainingZeroConsole), 0);
    assert.equal(Number(remainingZeroNetwork), 0);

    for (const envId of ['legacy-a', 'legacy-b']) {
      const stats = telemetry.telemetryStats(envId);
      assert.equal(stats.backfillPending, false);
      assert.equal(stats.rowCount, 600);
      assert.equal(stats.totalBytes, expectedBytes.get(envId));
    }

    // 再次打开验证迁移幂等
    telemetry.dispose();
    closeDatabases();
    const reopenedDb = openDatabase(dbPath);
    const reopenedTelemetry = new Telemetry(reopenedDb, { autoBackgroundSweep: false });
    assert.equal(reopenedTelemetry.telemetryStats('legacy-a').backfillPending, false);
    assert.equal(reopenedTelemetry.telemetryStats('legacy-a').totalBytes, expectedBytes.get('legacy-a'));
    reopenedTelemetry.dispose();
  } finally {
    closeDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F20 故障隔离熔断器：只读库与写错误零抛错、有界丢弃并支持 retryWrites 恢复', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-w4-telemetry-fault-'));
  const dbPath = path.join(tmpDir, 'warren.db');

  try {
    const db = openDatabase(dbPath);
    const telemetry = new Telemetry(db, {
      now: () => Date.parse('2026-12-25T00:00:00.000Z'),
      autoBackgroundSweep: false,
    });
    const fakeSession = makeFakeSession();
    const wc = makeFakeWebContents(3_001);
    telemetry.attachSession(fakeSession.session);
    telemetry.attachTab('fault-env', 'tab-f1', wc);

    wc.emit('console-message', {}, 'info', 'before-fault', 1, 'https://f.test/a.js');
    telemetry.flush();
    assert.equal(telemetry.consoleEntries('fault-env').length, 1);

    // ① 通过 SQLite 原生 query_only 模拟只读故障
    db.exec('PRAGMA query_only = ON');
    assert.doesNotThrow(() => {
      for (let i = 0; i < 120; i += 1) {
        wc.emit('console-message', {}, 'error', `fail-msg-${i}`, i, 'https://f.test/a.js');
        fakeSession.emitCompleted({
          id: i,
          webContentsId: 3_001,
          method: 'GET',
          url: `https://f.test/r/${i}`,
          statusCode: 500,
          resourceType: 'xhr',
        });
      }
      telemetry.flush();
      // 故障期间读查询也绝不抛错
      telemetry.consolePage('fault-env');
      telemetry.networkPage('fault-env');
      telemetry.telemetryStats('fault-env');
    });

    const faultHealth = telemetry.health();
    assert.equal(faultHealth.circuitOpen, true);
    assert.equal(faultHealth.retryable, true);
    assert.ok(faultHealth.droppedWrites >= 240, `droppedWrites 应累计丢弃，实际 ${faultHealth.droppedWrites}`);
    assert.equal(faultHealth.lastErrorCode, 'SQLITE_READONLY');

    // 仍处于只读状态时 retryWrites 保持熔断打开
    const stillBroken = telemetry.retryWrites();
    assert.equal(stillBroken.circuitOpen, true);

    // 恢复可写后 retryWrites 闭合熔断器，新事件正常落库
    db.exec('PRAGMA query_only = OFF');
    const recovered = telemetry.retryWrites();
    assert.equal(recovered.circuitOpen, false);
    assert.equal(recovered.lastErrorCode, undefined);

    wc.emit('console-message', {}, 'info', 'after-recovery', 99, 'https://f.test/a.js');
    fakeSession.emitCompleted({
      id: 999,
      webContentsId: 3_001,
      method: 'GET',
      url: 'https://f.test/recovered',
      statusCode: 200,
      resourceType: 'xhr',
    });
    telemetry.flush();
    assert.deepEqual(
      telemetry.consoleEntries('fault-env').map((e) => e.message),
      ['before-fault', 'after-recovery'],
    );
    assert.equal(telemetry.networkEntries('fault-env').length, 1);

    // ② 模拟 SQLITE_FULL 写事务抛错（覆盖 error code 提取与不崩溃）
    const origExec = db.exec.bind(db);
    db.exec = ((sql: string) => {
      if (sql === 'BEGIN' || sql === 'BEGIN IMMEDIATE') {
        throw new Error('SQLITE_FULL: database or disk is full');
      }
      return origExec(sql);
    }) as typeof db.exec;

    const droppedBeforeFull = telemetry.health().droppedWrites;
    assert.doesNotThrow(() => {
      wc.emit('console-message', {}, 'error', 'disk-full-msg', 2, 'https://f.test/full.js');
      telemetry.flush();
    });
    const fullHealth = telemetry.health();
    assert.equal(fullHealth.circuitOpen, true);
    assert.equal(fullHealth.lastErrorCode, 'SQLITE_FULL');
    assert.ok(fullHealth.droppedWrites > droppedBeforeFull);

    db.exec = origExec;
    assert.equal(telemetry.retryWrites().circuitOpen, false);
    telemetry.dispose();
  } finally {
    closeDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F20 字节上限：低于 6,000 行但超过 20 MiB 时真实触发 16 MiB 裁剪且账实零漂移', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-w4-telemetry-bytes-'));
  const dbPath = path.join(tmpDir, 'warren.db');
  const clockMs = Date.parse('2026-12-20T00:00:00.000Z');

  try {
    const db = openDatabase(dbPath);
    const telemetry = new Telemetry(db, { now: () => clockMs, autoBackgroundSweep: false });
    const payload = 'b'.repeat(8_050); // 单条约 8.1 KiB，2,600 条约 20.6 MiB（远小于 6,000 行上限）

    // 分布到 20 个标签（每标签 130 条 < 300），确保只触发环境级 16 MiB 字节裁剪
    for (let t = 0; t < 20; t += 1) {
      const wc = makeFakeWebContents(40_000 + t);
      telemetry.attachTab('bytes-env', `bytes-tab-${t}`, wc);
      for (let i = 0; i < 130; i += 1) {
        wc.emit('console-message', {}, 'info', `t=${t}-i=${i}-${payload}`, i, 'https://bytes.test/app.js');
      }
    }
    telemetry.flush();

    const dbTotals = envDbTotals(db, 'bytes-env');
    const stats = telemetry.telemetryStats('bytes-env');
    assert.ok(dbTotals.rows < TELEMETRY_LIMITS.perEnvMaxRows, `应由字节预算主导淘汰，实际行数 ${dbTotals.rows}`);
    assert.ok(dbTotals.bytes <= TELEMETRY_LIMITS.perEnvMaxBytes, `逻辑字节应 <= 16 MiB，实际 ${dbTotals.bytes}`);
    assert.equal(stats.rowCount, dbTotals.rows);
    assert.equal(stats.totalBytes, dbTotals.bytes);
    assert.ok(stats.truncatedCount > 0);
    telemetry.dispose();
  } finally {
    closeDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F20 单标签 300 条 console + 300 条 network 与环境总预算交错裁剪零漂移', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-w4-telemetry-interleaved-'));
  const dbPath = path.join(tmpDir, 'warren.db');
  let clockMs = Date.parse('2026-12-20T00:00:00.000Z');

  try {
    const db = openDatabase(dbPath);
    const telemetry = new Telemetry(db, { now: () => clockMs, autoBackgroundSweep: false });
    const ses = makeFakeSession();
    telemetry.attachSession(ses.session);

    // 预置 20 个后台标签 × 275 条 = 5,500 条
    for (let t = 0; t < 20; t += 1) {
      const wc = makeFakeWebContents(50_000 + t);
      telemetry.attachTab('mix-env', `bg-tab-${t}`, wc);
      for (let i = 0; i < 275; i += 1) {
        clockMs += 10;
        wc.emit('console-message', {}, 'info', `bg-${t}-${i}`, i, 'https://mix.test/bg.js');
      }
    }

    // 同一活跃标签交错写入 400 条 console + 400 条 network，同时触发 pruneConsole、pruneNetwork 与环境 6,000 行裁剪
    const hotWc = makeFakeWebContents(50_999);
    telemetry.attachTab('mix-env', 'hot-tab', hotWc);
    for (let i = 0; i < 400; i += 1) {
      clockMs += 10;
      hotWc.emit('console-message', {}, 'warn', `hot-c-${i}`, i, 'https://mix.test/hot.js');
      ses.emitCompleted({
        id: i + 1,
        webContentsId: 50_999,
        method: 'GET',
        url: `https://mix.test/api/${i}`,
        statusCode: 200,
        resourceType: 'xhr',
      });
    }
    telemetry.flush();

    const hotConsoleCount = (
      db
        .prepare("SELECT COUNT(*) AS cnt FROM console_entries WHERE env_id = 'mix-env' AND tab_id = 'hot-tab'")
        .get() as { cnt: number }
    ).cnt;
    const hotNetworkCount = (
      db
        .prepare("SELECT COUNT(*) AS cnt FROM network_entries WHERE env_id = 'mix-env' AND tab_id = 'hot-tab'")
        .get() as { cnt: number }
    ).cnt;
    const dbTotals = envDbTotals(db, 'mix-env');
    const stats = telemetry.telemetryStats('mix-env');

    assert.equal(Number(hotConsoleCount), TELEMETRY_LIMITS.perActiveTabLimit);
    assert.equal(Number(hotNetworkCount), TELEMETRY_LIMITS.perActiveTabLimit);
    // 5500 背景行 + 325×2 热行触发环境预算裁剪至 6000（背景剩 5350），随后 350×2 触发单标签裁剪掉 100 行 -> 精确 5950
    assert.ok(dbTotals.rows <= TELEMETRY_LIMITS.perEnvMaxRows);
    assert.ok(dbTotals.rows >= 5_900, `交错裁剪后保留行数异常偏低: ${dbTotals.rows}`);
    assert.ok(dbTotals.bytes <= TELEMETRY_LIMITS.perEnvMaxBytes);
    assert.equal(stats.rowCount, dbTotals.rows);
    assert.equal(stats.totalBytes, dbTotals.bytes);
    assert.equal(telemetry.consolePage('mix-env', { sinceId: 0 }).historyTruncated, true);
    assert.equal(telemetry.networkPage('mix-env', { sinceId: 0 }).historyTruncated, true);
    telemetry.dispose();
  } finally {
    closeDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F20 跨表分块合并顺序：4,000 旧 console + 3,000 新 network 淘汰后 3,000 新 network 100% 存活', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-w4-telemetry-order-'));
  const dbPath = path.join(tmpDir, 'warren.db');
  const baseMs = Date.parse('2026-12-20T00:00:00.000Z');
  let clockMs = baseMs;

  try {
    const db = openDatabase(dbPath);
    const telemetry = new Telemetry(db, { now: () => clockMs, autoBackgroundSweep: false });
    const ses = makeFakeSession();
    telemetry.attachSession(ses.session);

    // 4,000 条较旧 console（20 tabs × 200 条）
    for (let t = 0; t < 20; t += 1) {
      const wc = makeFakeWebContents(60_000 + t);
      telemetry.attachTab('order-env', `c-tab-${t}`, wc);
      for (let i = 0; i < 200; i += 1) {
        const idx = t * 200 + i;
        clockMs = baseMs + idx * 1_000;
        wc.emit('console-message', {}, 'info', `old-c-${idx}`, idx, 'https://order.test/app.js');
      }
    }

    // 3,000 条较新 network（15 tabs × 200 条，时间戳全部严格晚于全部 console）
    for (let t = 0; t < 15; t += 1) {
      const wcId = 61_000 + t;
      const wc = makeFakeWebContents(wcId);
      telemetry.attachTab('order-env', `n-tab-${t}`, wc);
      for (let i = 0; i < 200; i += 1) {
        const idx = t * 200 + i;
        clockMs = baseMs + (5_000 + idx) * 1_000;
        ses.emitCompleted({
          id: idx + 1,
          webContentsId: wcId,
          method: 'GET',
          url: `https://order.test/new/${idx}`,
          statusCode: 200,
          resourceType: 'xhr',
        });
      }
    }
    telemetry.flush();

    const consoleCount = (
      db.prepare("SELECT COUNT(*) AS cnt FROM console_entries WHERE env_id = 'order-env'").get() as { cnt: number }
    ).cnt;
    const networkCount = (
      db.prepare("SELECT COUNT(*) AS cnt FROM network_entries WHERE env_id = 'order-env'").get() as { cnt: number }
    ).cnt;
    const oldestConsole = db
      .prepare("SELECT message FROM console_entries WHERE env_id = 'order-env' ORDER BY at ASC, id ASC LIMIT 1")
      .get() as { message: string };
    const dbTotals = envDbTotals(db, 'order-env');
    const stats = telemetry.telemetryStats('order-env');

    assert.equal(Number(networkCount), 3_000, '3,000 条较新 network 必须 100% 存活');
    assert.equal(Number(consoleCount), 3_000, '应仅淘汰最旧的 1,000 条 console');
    assert.equal(oldestConsole.message, 'old-c-1000', '幸存最旧 console 必须为 old-c-1000');
    assert.equal(stats.rowCount, dbTotals.rows);
    assert.equal(stats.totalBytes, dbTotals.bytes);
    telemetry.dispose();
  } finally {
    closeDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F20 熔断态清理与墓碑防复活：SQLITE_FULL 下仍直删释放空间，SQLITE_READONLY 显式报错且恢复后不复活旧日志', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-w4-telemetry-tombstone-'));
  const dbPath = path.join(tmpDir, 'warren.db');

  try {
    const db = openDatabase(dbPath);
    let failConsoleInsert = false;
    const origPrepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.startsWith('INSERT INTO console_entries')) {
        const origRun = stmt.run.bind(stmt);
        stmt.run = ((...args: unknown[]) => {
          if (failConsoleInsert) {
            throw new Error('SQLITE_FULL: database or disk is full');
          }
          return origRun(...(args as Parameters<typeof origRun>));
        }) as typeof stmt.run;
      }
      return stmt;
    }) as typeof db.prepare;

    const telemetry = new Telemetry(db, {
      now: () => Date.parse('2026-12-25T00:00:00.000Z'),
      autoBackgroundSweep: false,
    });
    const ses = makeFakeSession();
    telemetry.attachSession(ses.session);

    const wcFull = makeFakeWebContents(70_001);
    const wcRoClear = makeFakeWebContents(70_002);
    const wcRoDel = makeFakeWebContents(70_003);
    telemetry.attachTab('full-clear', 'tab-fc', wcFull);
    telemetry.attachTab('ro-clear', 'tab-rc', wcRoClear);
    telemetry.attachTab('ro-del', 'tab-rd', wcRoDel);

    wcFull.emit('console-message', {}, 'info', 'full-old', 1, 'https://fc.test/a.js');
    wcRoClear.emit('console-message', {}, 'info', 'rc-old', 1, 'https://rc.test/a.js');
    wcRoDel.emit('console-message', {}, 'info', 'rd-old', 1, 'https://rd.test/a.js');
    ses.emitCompleted({
      id: 1,
      webContentsId: 70_003,
      method: 'GET',
      url: 'https://rd.test/old',
      statusCode: 200,
      resourceType: 'xhr',
    });
    telemetry.flush();

    // ① 模拟仅 INSERT 报 SQLITE_FULL 而 DELETE 可用：熔断态 clearEnvTelemetry 绝不能跳过物理 DELETE
    failConsoleInsert = true;
    wcFull.emit('console-message', {}, 'error', 'trigger-full', 2, 'https://fc.test/a.js');
    telemetry.flush();
    assert.equal(telemetry.health().circuitOpen, true);
    assert.equal(telemetry.health().lastErrorCode, 'SQLITE_FULL');

    const clearedFull = telemetry.clearEnvTelemetry('full-clear');
    assert.equal(clearedFull.rowCount, 0);
    assert.equal(envDbTotals(db, 'full-clear').rows, 0, '熔断态 clearEnvTelemetry 必须真实删除 SQLite 旧行');
    failConsoleInsert = false;
    db.prepare = origPrepare;
    assert.equal(telemetry.retryWrites().circuitOpen, false);

    // ② PRAGMA query_only = ON 下连 DELETE 也失败：clearEnvTelemetry 显式抛错，clear 不阻断，且两者均进入墓碑隐身态
    db.exec('PRAGMA query_only = ON');
    wcRoClear.emit('console-message', {}, 'error', 'trigger-ro', 2, 'https://rc.test/a.js');
    telemetry.flush();
    assert.equal(telemetry.health().circuitOpen, true);
    assert.equal(telemetry.health().lastErrorCode, 'SQLITE_READONLY');

    assert.throws(
      () => telemetry.clearEnvTelemetry('ro-clear'),
      (err: Error & { code?: string }) => err.code === 'SQLITE_READONLY',
    );
    assert.equal(telemetry.consoleEntries('ro-clear').length, 0);
    assert.equal(telemetry.telemetryStats('ro-clear').rowCount, 0);

    assert.doesNotThrow(() => telemetry.clear('ro-del'));
    assert.equal(telemetry.consoleEntries('ro-del').length, 0);
    assert.equal(telemetry.networkEntries('ro-del').length, 0);
    assert.equal(telemetry.telemetryStats('ro-del').rowCount, 0);
    // 物理行此时仍在库中（因只读无法删除）
    assert.ok(envDbTotals(db, 'ro-del').rows > 0);

    // ③ 恢复可写并同名重建 ro-del，retryWrites() 必须先物理清理墓碑再闭合熔断，绝不复活旧日志
    db.exec('PRAGMA query_only = OFF');
    const wcReborn = makeFakeWebContents(70_004);
    telemetry.attachTab('ro-del', 'tab-rd-reborn', wcReborn);
    const recovered = telemetry.retryWrites();
    assert.equal(recovered.circuitOpen, false);
    assert.equal(envDbTotals(db, 'ro-clear').rows, 0);
    assert.equal(envDbTotals(db, 'ro-del').rows, 0);

    wcReborn.emit('console-message', {}, 'info', 'reborn-fresh', 1, 'https://rd.test/new.js');
    telemetry.flush();
    assert.deepEqual(
      telemetry.consoleEntries('ro-del').map((row) => row.message),
      ['reborn-fresh'],
    );
    assert.equal(telemetry.networkEntries('ro-del').length, 0);
    telemetry.dispose();
  } finally {
    closeDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('F20 老库回填收尾：自动裁剪超 6,000 行 / 超 16 MiB / 超 7 天过期静默老环境', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-w4-telemetry-legacy-prune-'));
  const dbPath = path.join(tmpDir, 'warren.db');
  const nowMs = Date.parse('2026-12-25T00:00:00.000Z');

  try {
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE console_entries (
        id INTEGER PRIMARY KEY,
        env_id TEXT NOT NULL,
        tab_id TEXT NOT NULL,
        at TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        line INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE network_entries (
        id INTEGER PRIMARY KEY,
        env_id TEXT NOT NULL,
        tab_id TEXT NOT NULL,
        at TEXT NOT NULL,
        method TEXT NOT NULL,
        url TEXT NOT NULL,
        status INTEGER NOT NULL,
        resource_type TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT ''
      );
    `);

    const insC = legacyDb.prepare(
      'INSERT INTO console_entries (env_id, tab_id, at, level, message, line, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const recentBase = nowMs - 3_600_000;
    const expiredBase = nowMs - 8 * 86_400_000;
    const bigPayload = 'z'.repeat(8_000);

    legacyDb.exec('BEGIN');
    for (let i = 0; i < 6_500; i += 1) {
      insC.run(
        'legacy-over-rows',
        `t-${i % 30}`,
        new Date(recentBase + i * 100).toISOString(),
        'info',
        `r-${i}`,
        i,
        'a.js',
      );
    }
    for (let i = 0; i < 2_600; i += 1) {
      insC.run(
        'legacy-over-bytes',
        `tb-${i % 20}`,
        new Date(recentBase + i * 100).toISOString(),
        'info',
        bigPayload,
        i,
        'b.js',
      );
    }
    for (let i = 0; i < 20; i += 1) {
      insC.run('legacy-expired', 'te-0', new Date(expiredBase + i * 1000).toISOString(), 'info', `exp-${i}`, i, 'c.js');
    }
    legacyDb.exec('COMMIT');
    legacyDb.close();

    const db = openDatabase(dbPath);
    const telemetry = new Telemetry(db, { now: () => nowMs, autoBackgroundSweep: false });
    let pending = true;
    let steps = 0;
    while (pending && steps < 40) {
      const res = telemetry.runBackfillStep(500);
      pending = res.pending;
      steps += 1;
    }
    assert.equal(pending, false);

    // 无需任何新写入或手动调 sweepExpired，超限静默环境必须在回填收尾时即刻裁剪到位
    const overRowsDb = envDbTotals(db, 'legacy-over-rows');
    const overRowsStats = telemetry.telemetryStats('legacy-over-rows');
    assert.equal(overRowsDb.rows, TELEMETRY_LIMITS.perEnvMaxRows);
    assert.equal(overRowsStats.rowCount, overRowsDb.rows);
    assert.equal(overRowsStats.totalBytes, overRowsDb.bytes);

    const overBytesDb = envDbTotals(db, 'legacy-over-bytes');
    const overBytesStats = telemetry.telemetryStats('legacy-over-bytes');
    assert.ok(overBytesDb.rows < TELEMETRY_LIMITS.perEnvMaxRows);
    assert.ok(overBytesDb.bytes <= TELEMETRY_LIMITS.perEnvMaxBytes);
    assert.equal(overBytesStats.rowCount, overBytesDb.rows);
    assert.equal(overBytesStats.totalBytes, overBytesDb.bytes);

    const expiredDb = envDbTotals(db, 'legacy-expired');
    const expiredStats = telemetry.telemetryStats('legacy-expired');
    assert.equal(expiredDb.rows, 0);
    assert.equal(expiredStats.rowCount, 0);
    telemetry.dispose();
  } finally {
    closeDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
