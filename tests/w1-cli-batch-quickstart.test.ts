import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../bin/cli.mjs';
import { buildHelpText, validateCliInvocation } from '../bin/commands.mjs';
import { formatBatchResultText } from '../bin/delta-formatter.mjs';
import { createRpcClient } from '../bin/rpc-client.mjs';
import { executeBatch, type BatchClient } from '../src/main/browser/ops/batch.ts';
import { LeaseCoordinator, type ShieldLike, type TabManagerLike } from '../src/main/env/lease-coordinator.ts';
import { newTabPage } from '../src/main/newtab.ts';
import type { Environment } from '../src/shared/types.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const WRITE_CLI_VERBS = new Set([
  'browser open',
  'browser back',
  'browser forward',
  'browser reload',
  'browser click',
  'browser dblclick',
  'browser fill',
  'browser type',
  'browser press',
  'browser check',
  'browser uncheck',
  'browser select',
  'browser drag',
  'browser drop',
  'browser upload',
  'browser hover',
  'browser focus',
  'batch',
  'exec',
]);

function extractBashBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  for (const match of markdown.matchAll(/```(?:bash|sh)\n([\s\S]*?)```/g)) {
    blocks.push(match[1]!);
  }
  return blocks;
}

function splitBashTokens(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;
  for (const ch of line) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function extractWarrenCommandsFromBlock(block: string): string[] {
  const cmds: string[] = [];
  let heredoc: string | null = null;
  for (const raw of block.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (heredoc) {
      if (trimmed === heredoc) heredoc = null;
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) continue;
    const heredocMatch = trimmed.match(/<<'?([A-Z_]+)'?$/);
    if (heredocMatch) heredoc = heredocMatch[1]!;
    const cleaned = trimmed.replace(/\s*<<'?[A-Z_]+'?$/, '').replace(/\s+#.*$/, '');
    if (cleaned.startsWith('warren ') || /^LEASE_ID=\$\(warren\s/.test(cleaned)) {
      cmds.push(cleaned);
    }
  }
  return cmds;
}

function createFakeShield(): ShieldLike & {
  detachedCount: number;
  visible: boolean;
  markAttached: () => void;
  markDetached: () => void;
} {
  let attached = false;
  const shield = {
    detachedCount: 0,
    visible: false,
    get attached() {
      return attached;
    },
    setCallerLabel() {},
    setVisible(v: boolean) {
      shield.visible = v;
    },
    setBounds() {},
    destroy() {
      attached = false;
    },
    markAttached() {
      attached = true;
    },
    markDetached() {
      attached = false;
      shield.detachedCount += 1;
    },
  };
  return shield;
}

function createTestLeaseHarness() {
  let now = 1_700_000_000_000;
  const env: Environment = {
    id: 'quickstart',
    name: 'Quickstart',
    status: 'running',
    storagePath: '/tmp/quickstart',
    createdBy: 'agent',
    headed: true,
    order: 0,
    owner: 'none',
    activeSpaceId: 'agent',
    spaces: [],
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  const shield = createFakeShield();
  const fakeTabs: TabManagerLike = {
    showing: true,
    viewVisible: true,
    activeId: 't1',
    attachBelow: () => false,
    detachBelow: () => {},
    resolveRef: () => 't1',
    controller: () => undefined as never,
    active: () => undefined as never,
  };
  let coordinator!: LeaseCoordinator;
  coordinator = new LeaseCoordinator({
    getEnvironment: (id) => {
      if (id !== env.id) return undefined;
      const lease = coordinator?.liveLease(id);
      return lease ? { ...env, owner: lease.owner, leaseId: lease.leaseId, leaseExpiresAt: lease.expiresAt } : env;
    },
    getConfig: () => ({
      id: env.id,
      name: env.name,
      storagePath: env.storagePath,
      createdBy: env.createdBy,
      headed: true,
      order: 0,
      createdAt: env.createdAt,
      updatedAt: env.updatedAt,
    }),
    getControlPolicy: () => 'ask',
    getSpaceManager: () => fakeTabs,
    getSelectedId: () => env.id,
    getActiveSpace: () => 'agent',
    getViewVisible: () => true,
    getPageBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    getViewportSize: () => ({ width: 1280, height: 800 }),
    selectSpaceView: () => {},
    restoreDisplayedFocus: () => {},
    touch: () => {},
    recordEvent: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    createShield: () => shield,
    attachAndRaiseShield: () => {
      shield.markAttached();
    },
    detachShield: () => {
      shield.markDetached();
    },
    now: () => now,
  });
  return {
    coordinator,
    shield,
    advanceMs(ms: number) {
      now += ms;
    },
  };
}

async function withMockRpcServer(
  handler: (method: string, params: Record<string, unknown>) => unknown,
  fn: (ctx: {
    runtimeFile: string;
    calls: Array<{ method: string; params: Record<string, unknown> }>;
  }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'warren-w1-rpc-'));
  const socketPath = path.join(dir, 'envd.sock');
  const runtimeFile = path.join(dir, 'runtime.json');
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx < 0) return;
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      const req = JSON.parse(line) as { id: string; token?: string; method: string; params?: Record<string, unknown> };
      const params = req.params ?? {};
      calls.push({ method: req.method, params });
      try {
        const result = handler(req.method, params);
        socket.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
      } catch (err) {
        const e = err as Error & {
          code?: string;
          reason?: string;
          expiredAt?: number;
          details?: Record<string, unknown>;
        };
        socket.write(
          JSON.stringify({
            id: req.id,
            ok: false,
            error: {
              code: e.code ?? 'INTERNAL',
              message: e.message,
              ...(e.reason ? { reason: e.reason } : {}),
              ...(e.expiredAt !== undefined ? { expiredAt: e.expiredAt } : {}),
              ...(e.details ? { details: e.details } : {}),
            },
          }) + '\n',
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  writeFileSync(runtimeFile, JSON.stringify({ socketPath, token: 'test-token' }), 'utf8');
  try {
    await fn({ runtimeFile, calls });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  const out: string[] = [];
  const err: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  const origErr = console.error;
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' ') + '\n');
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' ') + '\n');
  try {
    const result = await fn();
    return { result, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origWrite;
    console.log = origLog;
    console.error = origErr;
  }
}

function createBatchTestClient(behavior: {
  step2Error?: Error;
  onWrite?: (label: string) => void;
}): BatchClient & { writes: string[] } {
  const writes: string[] = [];
  const url = 'http://127.0.0.1:18899/form';
  return {
    writes,
    currentUrl: () => url,
    title: async () => 'Form Fixture',
    async navigate() {
      writes.push('navigate');
      behavior.onWrite?.('navigate');
      return { url };
    },
    goBack() {},
    goForward() {},
    async reload() {
      return {};
    },
    async click() {
      writes.push('click');
      behavior.onWrite?.('click');
      return { ok: true };
    },
    async dblclick() {},
    async hover() {},
    async focus() {},
    async fill(target, value) {
      writes.push(`fill:${String(target)}=${value}`);
      behavior.onWrite?.(`fill:${String(target)}=${value}`);
      return { ok: true };
    },
    async check() {
      if (behavior.step2Error) throw behavior.step2Error;
      writes.push('check');
      return { checked: true };
    },
    async selectOption() {},
    async press() {},
    async waitForTimeout() {},
    async snapshot() {
      return [];
    },
    async snapshotWithRefs() {
      return [];
    },
    async events() {
      return [];
    },
    async evaluate() {
      return null;
    },
  };
}

test('F01 · F17 · F21：文档与 quickstart-manifest 同源无自锁、无原子误导、无错误域名白名单表述', () => {
  const manifest = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'docs', 'examples', 'quickstart-manifest.json'), 'utf8'),
  ) as {
    startUrl: string;
    autoLease: { commands: string[] };
    explicitLease: { commands: string[] };
  };
  assert.equal(manifest.startUrl, 'warren://newtab');
  assert.ok(
    manifest.autoLease.commands.every((cmd) => !cmd.includes('env acquire')),
    'autoLease 序列绝不能出现 env acquire',
  );
  assert.ok(
    manifest.autoLease.commands.every((cmd) => !cmd.includes('example.com')),
    'autoLease 不应依赖外网 example.com',
  );
  for (const cmd of manifest.explicitLease.commands) {
    if (/^warren\s+(?:browser open|batch|exec|env renew|env release)\b/.test(cmd)) {
      assert.match(cmd, /--lease=/, `explicitLease 命令缺少 --lease: ${cmd}`);
    }
  }

  const docPaths = ['README.zh-CN.md', 'README.md', 'skills/warren/SKILL.md'];
  const forbiddenPhrases = [
    '原子批处理',
    'Atomic batch',
    'atomic batch',
    '强制非空域名白名单',
    'enforce non-empty domain allowlists',
    'https://example.com',
    'click @1',
  ];

  for (const rel of docPaths) {
    const text = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    for (const phrase of forbiddenPhrases) {
      assert.ok(!text.includes(phrase), `${rel} 不应再包含 "${phrase}"`);
    }
    const blocks = extractBashBlocks(text);
    assert.ok(blocks.length > 0, `${rel} 必须包含 bash 代码块`);
    for (const block of blocks) {
      const cmds = extractWarrenCommandsFromBlock(block);
      let acquiredInBlock = false;
      for (const cmd of cmds) {
        if (/warren\s+env\s+acquire\b/.test(cmd)) {
          acquiredInBlock = true;
          continue;
        }
        if (/warren\s+env\s+release\b/.test(cmd)) {
          acquiredInBlock = false;
          continue;
        }
        if (cmd.startsWith('warren ')) {
          const argv = splitBashTokens(cmd).slice(1);
          const check = validateCliInvocation(argv);
          assert.equal(check.ok, true, `${rel} 非法 CLI 命令: ${cmd} -> ${check.reason ?? ''}`);
          const verb = WRITE_CLI_VERBS.has(`${argv[0]} ${argv[1]}`)
            ? `${argv[0]} ${argv[1]}`
            : WRITE_CLI_VERBS.has(argv[0]!)
              ? argv[0]!
              : null;
          if (acquiredInBlock && verb) {
            assert.match(cmd, /--lease=/, `${rel} 在 env acquire 之后存在漏传 --lease 的自锁命令: ${cmd}`);
          }
        }
      }
    }
    for (const expected of manifest.autoLease.commands) {
      assert.ok(text.includes(expected), `${rel} 缺少 quickstart-manifest autoLease 命令: ${expected}`);
    }
    for (const expected of manifest.explicitLease.commands) {
      assert.ok(text.includes(expected), `${rel} 缺少 quickstart-manifest explicitLease 命令: ${expected}`);
    }
  }

  for (const rel of ['src/main/newtab.ts', 'src/main/rpc/browser.ts', 'bin/commands.mjs']) {
    const src = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(!/原子批处理|Atomic batch/i.test(src), `${rel} 不应包含原子批处理表述`);
  }

  const newTabHtml = newTabPage({ id: 'quickstart', name: 'Quickstart' });
  assert.match(newTabHtml, /warren:\/\/newtab/);
  assert.match(newTabHtml, /warren env finish quickstart/);
  assert.doesNotMatch(newTabHtml, /example\.com/);
});

test('F01.3 + F08 CLI：真实 LeaseCoordinator + RPC client 验证自动租约、自锁精准指引、人工接管与过期错误', async () => {
  const { coordinator, shield, advanceMs } = createTestLeaseHarness();
  let navCount = 0;

  await withMockRpcServer(
    (method, params) => {
      const id = String(params.id ?? 'quickstart');
      switch (method) {
        case 'env.acquire':
          return coordinator.acquire(
            id,
            'agent',
            typeof params.label === 'string' ? params.label : 'cli',
            'agent',
            typeof params.leaseId === 'string' ? params.leaseId : undefined,
          );
        case 'env.renew':
          return coordinator.renew(id, String(params.leaseId ?? ''));
        case 'env.release':
          coordinator.release(id, String(params.leaseId ?? ''), 'agent', {
            keepSession: Boolean(params.keepSession),
          });
          return { ok: true };
        case 'env.finish':
          return { ok: true, ...coordinator.finishAgentSession(id, 'agent') };
        case 'browser.navigate':
          coordinator.assertWritable(id, typeof params.leaseId === 'string' ? params.leaseId : undefined, 'agent');
          navCount += 1;
          return { url: params.url, navigation: 'navigated' };
        case 'browser.read':
          return { url: 'warren://newtab', title: 'New Tab', text: 'ready' };
        case 'env.create':
          return { id: params.id, groupId: params.groupId };
        default:
          return { ok: true };
      }
    },
    async ({ runtimeFile, calls }) => {
      const rpc = createRpcClient({ runtimeFile, callerLabel: 'w1-test' });

      // 1. 自动租约闭环：browser open --read + env finish
      const autoOpen = await captureOutput(() =>
        runCli(['browser', 'open', 'quickstart', 'warren://newtab', '--read'], { rpc }),
      );
      assert.equal(autoOpen.result, 0);
      assert.equal(navCount, 1);
      assert.equal(coordinator.liveLease('quickstart'), undefined, '单条自动命令结束后写锁应已释放');
      assert.equal(coordinator.agentSession('quickstart')?.active, true, '托管会话应保持活跃');
      assert.equal(shield.attached, true);

      const finishRes = await captureOutput(() => runCli(['env', 'finish', 'quickstart'], { rpc }));
      assert.equal(finishRes.result, 0);
      assert.equal(coordinator.agentSession('quickstart'), undefined);
      assert.equal(shield.attached, false);

      // 2. 显式 acquire 后漏传 --lease -> ENV_BUSY 精确指引且不泄露 leaseId、不破坏原锁、不诱导再 acquire
      const acqOut = await captureOutput(() =>
        runCli(['env', 'acquire', 'quickstart', '--label=holder-script', '--json'], { rpc }),
      );
      assert.equal(acqOut.result, 0);
      const acquired = JSON.parse(acqOut.stdout) as { leaseId: string };
      assert.ok(acquired.leaseId.length > 8);

      let busyError: (Error & { code?: string; details?: { hint?: string; remedy?: string } }) | undefined;
      try {
        await captureOutput(() => runCli(['browser', 'open', 'quickstart', 'warren://newtab'], { rpc }));
      } catch (err) {
        busyError = err as Error & { code?: string; details?: { hint?: string; remedy?: string } };
      }
      assert.ok(busyError, '漏传 --lease 必须抛出 ENV_BUSY');
      assert.equal(busyError.code, 'ENV_BUSY');
      assert.equal(navCount, 1, '被拒的调用不得产生导航副作用');
      const hint = busyError.details?.hint ?? '';
      const remedy = busyError.details?.remedy ?? '';
      assert.match(hint, /holder-script/);
      assert.match(hint, /--lease=<leaseId>/);
      assert.match(hint, /warren env release quickstart/);
      assert.doesNotMatch(remedy, /env acquire/, 'remedy 绝不能诱导再次 env acquire');
      assert.ok(!busyError.message.includes(acquired.leaseId), '错误 message 不得泄露 leaseId');
      assert.ok(!hint.includes(acquired.leaseId), '错误 hint 不得泄露 leaseId');
      assert.ok(!JSON.stringify(busyError.details ?? {}).includes(acquired.leaseId), 'details 不得泄露 leaseId');

      // 原显式锁仍然有效，带上 --lease 后继续成功
      const explicitOpen = await captureOutput(() =>
        runCli(['browser', 'open', 'quickstart', 'warren://newtab', `--lease=${acquired.leaseId}`], { rpc }),
      );
      assert.equal(explicitOpen.result, 0);
      assert.equal(navCount, 2);

      // 3. 过期 --lease 清晰返回 ENV_NOT_LEASED (reason=expired)
      advanceMs(120_000);
      let expiredErr: (Error & { code?: string; reason?: string }) | undefined;
      try {
        await runCli(['browser', 'open', 'quickstart', 'warren://newtab', `--lease=${acquired.leaseId}`], { rpc });
      } catch (err) {
        expiredErr = err as Error & { code?: string; reason?: string };
      }
      assert.equal(expiredErr?.code, 'ENV_NOT_LEASED');
      assert.equal(expiredErr?.reason, 'expired');

      // 4. 人工接管返回明确 user_takeover 指引
      coordinator.takeover('quickstart', 'human-ui', 'agent');
      let takeoverErr:
        (Error & { code?: string; reason?: string; details?: { hint?: string; remedy?: string } }) | undefined;
      try {
        await captureOutput(() => runCli(['browser', 'open', 'quickstart', 'warren://newtab'], { rpc }));
      } catch (err) {
        takeoverErr = err as Error & {
          code?: string;
          reason?: string;
          details?: { hint?: string; remedy?: string };
        };
      }
      assert.equal(takeoverErr?.code, 'ENV_BUSY');
      assert.equal(takeoverErr?.reason, 'user_takeover');
      assert.match(takeoverErr?.details?.hint ?? '', /人工接管/);
      assert.doesNotMatch(takeoverErr?.details?.remedy ?? '', /env acquire/);

      // 5. env create --group=<id> 透传 groupId，--group=none 省略 groupId，help 含说明
      const createOut = await captureOutput(() =>
        runCli(['env', 'create', 'alpha', '--group=grp-1', '--json'], { rpc }),
      );
      assert.equal(createOut.result, 0);
      const createCall = calls.findLast((c) => c.method === 'env.create');
      assert.deepEqual(createCall?.params, {
        id: 'alpha',
        groupId: 'grp-1',
      });
      const ungroupedOut = await captureOutput(() =>
        runCli(['env', 'create', 'beta', '--group=none', '--json'], { rpc }),
      );
      assert.equal(ungroupedOut.result, 0);
      assert.deepEqual(calls.findLast((c) => c.method === 'env.create')?.params, { id: 'beta' });
      assert.match(buildHelpText(), /warren env create <name> \[--group=<分组ID>\]/);
    },
  );

  // 6. enrichLeaseError 兜底：即使旧核心返回误导性的 "warren env acquire" remedy，CLI 仍纠偏为传 --lease/release 指引
  await withMockRpcServer(
    (method) => {
      if (method === 'env.acquire') {
        throw Object.assign(new Error('busy'), {
          code: 'ENV_BUSY',
          details: {
            hint: '请再运行 warren env acquire quickstart',
            remedy: 'warren env acquire quickstart --wait=10000',
            data: { holderLabel: 'legacy-holder', remainingSec: 42 },
          },
        });
      }
      return { ok: true };
    },
    async ({ runtimeFile }) => {
      const rpc = createRpcClient({ runtimeFile, callerLabel: 'w1-legacy-test' });
      let err: (Error & { code?: string; details?: { hint?: string; remedy?: string } }) | undefined;
      try {
        await runCli(['browser', 'open', 'quickstart', 'warren://newtab'], { rpc });
      } catch (e) {
        err = e as Error & { code?: string; details?: { hint?: string; remedy?: string } };
      }
      assert.equal(err?.code, 'ENV_BUSY');
      assert.match(err?.details?.hint ?? '', /--lease=<leaseId>/);
      assert.match(err?.details?.hint ?? '', /legacy-holder/);
      assert.doesNotMatch(err?.details?.remedy ?? '', /env acquire/);
    },
  );
});

test('F17：executeBatch 实测 --bail、非 --bail 不连续成功、hardStop、TIMEOUT 进 unknownSteps 与文本回执一致性', async () => {
  const steps = [
    { cmd: 'fill' as const, target: '#a', value: 'draft-a' },
    { cmd: 'check' as const, target: '#a' },
    { cmd: 'fill' as const, target: '#b', value: 'draft-b' },
  ];

  // 1. --bail：步 1 副作用保留、步 2 失败、步 3 进 skippedSteps
  const bailClient = createBatchTestClient({
    step2Error: Object.assign(new Error('not checkable'), { code: 'TARGET_NOT_FILLABLE' }),
  });
  const bailRes = await executeBatch({ steps, bail: true, settleMs: 0, controller: bailClient });
  assert.equal(bailRes.ok, false);
  assert.deepEqual(bailClient.writes, ['fill:#a=draft-a'], '步 1 副作用应保留，步 3 不得执行');
  assert.deepEqual(bailRes.summary.succeededSteps, [1]);
  assert.deepEqual(bailRes.summary.failedSteps, [2]);
  assert.deepEqual(bailRes.summary.skippedSteps, [3]);
  assert.deepEqual(bailRes.summary.unknownSteps, []);
  assert.equal(bailRes.summary.totalSteps, 3);
  assert.equal(bailRes.summary.stopReason, 'bail');
  assert.match(bailRes.summary.recoveryHint ?? '', /snapshot/);
  const bailText = formatBatchResultText(bailRes);
  assert.match(bailText, /✗ batch 1\/2 steps ok \(bailed at step 2\)/);
  assert.match(bailText, /已完成=#1/);
  assert.match(bailText, /失败=#2/);
  assert.match(bailText, /未执行=#3/);
  assert.match(bailText, /恢复指引:/);
  assert.deepEqual(bailRes.summary.finalTarget, {
    url: 'http://127.0.0.1:18899/form',
    title: 'Form Fixture',
  });

  // 2. 非 --bail：步 1、步 3 成功（不连续），步 2 失败
  const contClient = createBatchTestClient({
    step2Error: Object.assign(new Error('not checkable'), { code: 'TARGET_NOT_FILLABLE' }),
  });
  const contRes = await executeBatch({ steps, bail: false, settleMs: 0, controller: contClient });
  assert.equal(contRes.ok, false);
  assert.deepEqual(contClient.writes, ['fill:#a=draft-a', 'fill:#b=draft-b']);
  assert.deepEqual(contRes.summary.succeededSteps, [1, 3]);
  assert.deepEqual(contRes.summary.failedSteps, [2]);
  assert.deepEqual(contRes.summary.skippedSteps, []);
  assert.deepEqual(contRes.summary.unknownSteps, []);
  assert.equal(contRes.summary.stopReason, 'completed-with-errors');
  const contText = formatBatchResultText(contRes);
  assert.match(contText, /已完成=#1, #3/);
  assert.match(contText, /失败=#2/);

  // 3. hardStop（CONTROL_REVOKED）：即使 bail=false 也中止后续步骤
  const hsClient = createBatchTestClient({
    step2Error: Object.assign(new Error('user takeover'), { code: 'CONTROL_REVOKED' }),
  });
  const hsRes = await executeBatch({ steps, bail: false, settleMs: 0, controller: hsClient });
  assert.equal(hsRes.ok, false);
  assert.equal(hsRes.hardStop?.code, 'CONTROL_REVOKED');
  assert.deepEqual(hsRes.summary.succeededSteps, [1]);
  assert.deepEqual(hsRes.summary.failedSteps, [2]);
  assert.deepEqual(hsRes.summary.skippedSteps, [3]);
  assert.deepEqual(hsRes.summary.unknownSteps, []);
  assert.equal(hsRes.summary.stopReason, 'hard-stop');
  const hsText = formatBatchResultText(hsRes);
  assert.match(hsText, /✗ batch 1\/2 steps ok \(hard-stop at step 2\)/);
  assert.match(hsText, /未执行=#3/);

  // 4. TIMEOUT：步 2 归入 unknownSteps 而非 failedSteps / skippedSteps
  const timeoutClient = createBatchTestClient({
    step2Error: Object.assign(new Error('RPC timeout'), { code: 'TIMEOUT' }),
  });
  const timeoutRes = await executeBatch({ steps, bail: true, settleMs: 0, controller: timeoutClient });
  assert.equal(timeoutRes.ok, false);
  assert.deepEqual(timeoutRes.summary.succeededSteps, [1]);
  assert.deepEqual(timeoutRes.summary.failedSteps, []);
  assert.deepEqual(timeoutRes.summary.unknownSteps, [2]);
  assert.deepEqual(timeoutRes.summary.skippedSteps, [3]);
  assert.equal(timeoutRes.results[1]?.outcome, 'unknown');
  assert.match(timeoutRes.summary.recoveryHint ?? '', /结果未知/);
  const timeoutText = formatBatchResultText(timeoutRes);
  assert.match(timeoutText, /\[结果未知\]/);
  assert.match(timeoutText, /未知=#2/);
  assert.match(timeoutText, /未执行=#3/);
});

test('F01 实跑 quickstart-manifest 全命令序列（含真实 node stdin 管道解析 LEASE_ID）与野生 flag 负控', async () => {
  // 负控：野生 flag 必须被 validateCliInvocation 拒绝
  const rejectedInvocations: string[][] = [
    ['env', 'create', 'quickstart', '--bogus-flag', '--nonexistent=123'],
    ['browser', 'open', 'quickstart', '--totally-wrong'],
    ['batch', 'quickstart', '--fake'],
    ['--skill', '--bogus'],
    ['--bogus-top'],
  ];
  for (const argv of rejectedInvocations) {
    const check = validateCliInvocation(argv);
    assert.equal(check.ok, false, `野生 flag 应被拒绝: ${argv.join(' ')}`);
    assert.match(check.reason ?? '', /未知选项/);
  }

  const manifest = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'docs', 'examples', 'quickstart-manifest.json'), 'utf8'),
  ) as {
    autoLease: { commands: string[] };
    explicitLease: { commands: string[] };
  };
  const { coordinator, shield } = createTestLeaseHarness();
  const seenMethods: string[] = [];

  await withMockRpcServer(
    (method, params) => {
      seenMethods.push(method);
      const id = String(params.id ?? 'quickstart');
      switch (method) {
        case 'env.create':
          return { id, startUrl: params.startUrl };
        case 'env.start':
          return { id, status: 'running' };
        case 'env.acquire':
          return coordinator.acquire(
            id,
            'agent',
            typeof params.label === 'string' ? params.label : 'cli',
            'agent',
            typeof params.leaseId === 'string' ? params.leaseId : undefined,
          );
        case 'env.renew':
          return coordinator.renew(id, String(params.leaseId ?? ''));
        case 'env.release':
          coordinator.release(id, String(params.leaseId ?? ''), 'agent', {
            keepSession: Boolean(params.keepSession),
          });
          return { ok: true };
        case 'env.finish':
          return { ok: true, ...coordinator.finishAgentSession(id, 'agent') };
        case 'browser.navigate':
          coordinator.assertWritable(id, typeof params.leaseId === 'string' ? params.leaseId : undefined, 'agent');
          return { url: params.url, navigation: 'navigated' };
        case 'browser.read':
          return { url: 'warren://newtab', title: 'New Tab', text: 'ready' };
        case 'browser.snapshot':
          return { url: 'warren://newtab', title: 'New Tab', nodes: [] };
        case 'browser.batch':
          coordinator.assertWritable(id, typeof params.leaseId === 'string' ? params.leaseId : undefined, 'agent');
          return {
            ok: true,
            results: [{ step: 1, cmd: 'snapshot', ok: true, outcome: 'succeeded' }],
            summary: {
              totalSteps: 1,
              succeededSteps: [1],
              failedSteps: [],
              skippedSteps: [],
              unknownSteps: [],
              stopReason: 'completed',
              finalTarget: { url: 'warren://newtab', title: 'New Tab' },
            },
            delta: { url: 'warren://newtab', title: 'New Tab', urlChanged: false, titleChanged: false },
          };
        case 'exec.state.get':
          return { state: {} };
        case 'exec.state.clear':
          return { ok: true };
        default:
          return { ok: true };
      }
    },
    async ({ runtimeFile, calls }) => {
      const rpc = createRpcClient({ runtimeFile, callerLabel: 'w1-manifest-test' });

      // 1. 全量执行 autoLease.commands
      for (const cmd of manifest.autoLease.commands) {
        const argv = splitBashTokens(cmd).slice(1);
        const check = validateCliInvocation(argv);
        assert.equal(check.ok, true, `autoLease 命令校验失败: ${cmd} -> ${check.reason ?? ''}`);
        const res = await captureOutput(() => runCli(argv, { rpc }));
        assert.equal(res.result, 0, `autoLease 命令执行失败: ${cmd}\n${res.stderr}`);
      }
      assert.equal(coordinator.liveLease('quickstart'), undefined);
      assert.equal(coordinator.agentSession('quickstart'), undefined);
      assert.equal(shield.attached, false);

      // 2. 全量执行 explicitLease.commands（真实执行 acquire -> node stdin 解析 leaseId -> 替换 $LEASE_ID）
      const callsBeforeExplicit = calls.length;
      let capturedLeaseId = '';
      for (const rawCmd of manifest.explicitLease.commands) {
        const assignMatch = rawCmd.match(/^LEASE_ID=\$\((warren .+?) \| node -e ("(?:\\.|[^"])*")\)$/);
        if (assignMatch) {
          const acqArgv = splitBashTokens(assignMatch[1]!).slice(1);
          assert.equal(validateCliInvocation(acqArgv).ok, true, `acquire 命令校验失败: ${assignMatch[1]}`);
          const acqRun = await captureOutput(() => runCli(acqArgv, { rpc }));
          assert.equal(acqRun.result, 0, `acquire 执行失败: ${acqRun.stderr}`);
          const nodeExpr = JSON.parse(assignMatch[2]!) as string;
          capturedLeaseId = execFileSync(process.execPath, ['-e', nodeExpr], {
            input: acqRun.stdout,
            encoding: 'utf8',
          }).trim();
          assert.ok(capturedLeaseId.length > 8, `node 管道未能提取有效 leaseId: ${acqRun.stdout}`);
          continue;
        }
        assert.ok(capturedLeaseId, '后续显式租约命令前必须已通过 node 管道提取 LEASE_ID');
        const resolvedCmd = rawCmd.replaceAll('$LEASE_ID', capturedLeaseId);
        const argv = splitBashTokens(resolvedCmd).slice(1);
        const check = validateCliInvocation(argv);
        assert.equal(check.ok, true, `explicitLease 命令校验失败: ${rawCmd} -> ${check.reason ?? ''}`);
        const stdinText =
          argv[0] === 'batch' ? 'snapshot -i\n' : argv[0] === 'exec' ? 'emitResult({ ok: true });\n' : '';
        const res = await captureOutput(() => runCli(argv, { rpc, readStdin: async () => stdinText }));
        assert.equal(res.result, 0, `explicitLease 命令执行失败: ${rawCmd}\n${res.stderr}`);
      }

      const explicitCalls = calls.slice(callsBeforeExplicit);
      for (const method of ['browser.navigate', 'browser.batch', 'env.renew', 'env.release']) {
        const hit = explicitCalls.find((c) => c.method === method);
        assert.ok(hit, `explicitLease 未调用 ${method}`);
        assert.equal(hit.params.leaseId, capturedLeaseId, `${method} 必须携带提取到的 leaseId`);
      }
      assert.equal(coordinator.liveLease('quickstart'), undefined, 'env release 后写锁必须释放');
      assert.ok(seenMethods.includes('env.create'));
      assert.ok(seenMethods.includes('env.start'));
      assert.ok(seenMethods.includes('env.finish'));
    },
  );
});
