import assert from 'node:assert/strict';
import test from 'node:test';
import { runCli } from '../bin/cli.mjs';
import { parseCliFlags } from '../bin/commands.mjs';
import { ignoreExpectedCleanupError } from '../bin/expected-error.mjs';

void test('env reorder 保留首个环境 ID (CF-P1-06)', async () => {
  let sent: Record<string, unknown> | null = null;
  const rpc = {
    call: async (method: string, params: Record<string, unknown>) => {
      if (method === 'env.reorder') sent = params;
      return { ok: true };
    },
    withLease: async (_id: string, _f: unknown, _l: unknown, fn: (l: string) => unknown) => fn('l'),
    acquire: async () => ({ leaseId: 'l' }),
    handshake: async () => ({ connected: true, compatible: true }),
    startLeaseRenewer: () => () => {},
    defaultTimeoutMs: 5000,
  };
  await runCli(['env', 'reorder', '--group=g1', 'e3', 'e2', 'e1', '--json'], { rpc });
  assert.deepEqual((sent as { ids?: string[] } | null)?.ids, ['e3', 'e2', 'e1']);
});

void test('exec 自动与显式 --lease 双分支均传完整 3 参给 startLeaseRenewer (CF-P1-07)', async () => {
  const calls: unknown[][] = [];
  const exp = Date.now() + 5000;
  const rpc = {
    call: async (method: string) => {
      if (method === 'env.acquire') return { leaseId: 'lease-auto', expiresAt: exp };
      if (method === 'exec.state.get') return { state: {} };
      return { ok: true };
    },
    withLease: async (_id: string, _f: unknown, _l: unknown, fn: (l: string) => unknown) => fn('l'),
    acquire: async () => ({ leaseId: 'lease-auto', expiresAt: exp }),
    handshake: async () => ({ connected: true, compatible: true }),
    startLeaseRenewer: (...args: unknown[]) => {
      calls.push(args);
      return () => {};
    },
    defaultTimeoutMs: 5000,
  };

  await runCli(['exec', 'e1', '--no-tail-state'], { rpc, readStdin: async () => 'return 1;' });
  await runCli(['exec', 'e1', '--lease=lease-manual', `--expires=${exp}`, '--no-tail-state'], {
    rpc,
    readStdin: async () => 'return 2;',
  });

  assert.deepEqual(calls[0], ['e1', 'lease-auto', exp]);
  assert.deepEqual(calls[1], ['e1', 'lease-manual', exp]);
});

void test('BOOLEAN_FLAGS 正确解析 =false/0/no/off 且移除 block (CF-P2-11, CF-P2-13)', async () => {
  const seen: Record<string, Record<string, unknown>> = {};
  const rpc = {
    call: async (method: string, params: Record<string, unknown>) => {
      seen[method] = params;
      return { ok: true, dir: '/tmp', files: [] };
    },
    withLease: async (_id: string, _f: unknown, _l: unknown, fn: (l: string) => unknown) => fn('l'),
    acquire: async () => ({ leaseId: 'l' }),
    handshake: async () => ({ connected: true, compatible: true }),
    startLeaseRenewer: () => () => {},
    defaultTimeoutMs: 5000,
  };

  await runCli(['plugin', 'uninstall', 'com.acme.demo', '--purge-data=false', '--json'], { rpc });
  await runCli(['browser', 'click', 'e1', '#btn', '--humanize=false', '--new-tab=false', '--json'], { rpc });
  await runCli(['evidence', 'capture', 'e1', '--no-screenshot=false', '--json'], { rpc });
  await runCli(['browser', 'fill', 'e1', '#inp', 'v', '--clear=false', '--json'], { rpc });
  await runCli(['env', 'create', 'e2', '--headed=false', '--json'], { rpc });

  assert.equal(seen['plugin.uninstall']?.purgeData, undefined);
  assert.equal(seen['browser.click']?.humanize, undefined);
  assert.equal(seen['browser.click']?.newTab, false);
  assert.equal(seen['evidence.capture']?.screenshot, true);
  assert.equal(seen['browser.fill']?.clearFirst, false);
  assert.equal(seen['env.create']?.headed, false);

  const parsedBlock = parseCliFlags(['browser', 'read', 'e1', '--data', '--block', '0', '--json']);
  assert.equal((parsedBlock.flags as Record<string, unknown>).block, '0');
  assert.deepEqual(parsedBlock.rest, ['browser', 'read', 'e1']);

  assert.throws(() => parseCliFlags(['browser', 'click', 'e1', '#b', '--new-tab=maybe']));
});

void test('bin/expected-error 静默归类未打包 Electron app.asar Invalid package (CF-P3-02)', () => {
  const warnings: unknown[] = [];
  const onUnexpected = (err: unknown) => warnings.push(err);
  assert.equal(
    ignoreExpectedCleanupError(new Error('Invalid package /tmp/Electron.app/Contents/Resources/app.asar'), 'enoent', {
      onUnexpected,
    }),
    true,
  );
  assert.equal(
    ignoreExpectedCleanupError(
      Object.assign(new Error('Invalid package config'), { code: 'ERR_INVALID_PACKAGE_CONFIG' }),
      'enoent',
      { onUnexpected },
    ),
    true,
  );
  assert.equal(warnings.length, 0);
});
