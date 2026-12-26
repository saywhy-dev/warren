import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMutatingRpcMethod as isMutatingShared } from '../src/shared/rpc-protocol.ts';
import { isMutatingRpcMethod as isMutatingCli } from '../bin/rpc-client.mjs';
import { handlePluginSafeMode } from '../bin/commands/plugin-safe-mode.mjs';
import { handleRpcRequestLine } from '../src/main/rpc/registry.ts';
import { Store } from '../src/main/store.ts';
import { closeDatabases } from '../src/main/db.ts';

void test('CF-P2-01: system.safeModeStatus 只读契约双侧对齐且返回主进程实时内存态', async () => {
  assert.equal(isMutatingShared('system.safeModeStatus'), false);
  assert.equal(isMutatingCli('system.safeModeStatus'), false);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-sm-rpc-'));
  const store = new Store(path.join(dir, 'core'));
  await store.load();
  try {
    const resp = await handleRpcRequestLine(
      {
        manager: { list: () => [], get: () => undefined } as never,
        store,
        plugins: {} as never,
        isPackaged: false,
        quit: () => {},
        getSafeModeStatus: () => ({
          active: true,
          reason: 'boot-crash-loop',
          consecutiveUnreadyBoots: 2,
          detail: 'safe mode active',
        }),
      },
      'tok',
      JSON.stringify({ id: '1', token: 'tok', method: 'system.safeModeStatus', params: {} }),
    );
    assert.equal(resp.ok, true);
    assert.deepEqual(resp.result, {
      active: true,
      enabled: true,
      reason: 'boot-crash-loop',
      consecutiveUnreadyBoots: 2,
      detail: 'safe mode active',
      source: 'runtime',
    });
  } finally {
    closeDatabases();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('CF-P2-01: CLI safe-mode status 优先在线 RPC，离线回退磁盘哨兵', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-sm-cli-'));
  const prevHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = dir;
  writeFileSync(path.join(dir, 'boot-sentinel.json'), JSON.stringify({ consecutiveUnreadyBoots: 0 }));

  const origLog = console.log;
  const outputs: string[] = [];
  console.log = (...args: unknown[]) => outputs.push(args.join(' '));
  try {
    // 在线态：磁盘已清零，但主进程仍处于 boot-crash-loop 安全模式
    const rcOnline = await handlePluginSafeMode({
      args: ['plugin', 'safe-mode', 'status'],
      asJson: true,
      call: async (method: string) => {
        assert.equal(method, 'system.safeModeStatus');
        return {
          active: true,
          enabled: true,
          reason: 'boot-crash-loop',
          consecutiveUnreadyBoots: 2,
          source: 'runtime',
        };
      },
    });
    assert.equal(rcOnline, 0);
    const liveParsed = JSON.parse(outputs.pop()!);
    assert.equal(liveParsed.enabled, true);
    assert.equal(liveParsed.consecutiveUnreadyBoots, 2);
    assert.equal(liveParsed.source, 'runtime');

    // 离线态：连接 ENOENT 回退磁盘哨兵
    const rcOffline = await handlePluginSafeMode({
      args: ['plugin', 'safe-mode', 'status'],
      asJson: true,
      call: async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    assert.equal(rcOffline, 0);
    const diskParsed = JSON.parse(outputs.pop()!);
    assert.equal(diskParsed.enabled, false);
    assert.equal(diskParsed.source, 'disk');
  } finally {
    console.log = origLog;
    process.env.WARREN_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
