import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { runCli } from '../bin/cli.mjs';
import { runBatchCommand } from '../bin/commands/browser.mjs';
import { formatExecErrorSnippet, writeExecOutputFile } from '../bin/commands/system.mjs';
import { SUBS } from '../bin/commands.mjs';

interface RecordedCall {
  method: string;
  params: unknown;
}

function createFakeRpc(responses: Record<string, unknown> = {}) {
  const calls: RecordedCall[] = [];
  let leaseSeq = 0;

  const call = async (method: string, params?: unknown) => {
    calls.push({ method, params });
    if (Object.hasOwn(responses, method)) {
      const value = responses[method];
      return typeof value === 'function' ? (value as (p: unknown) => unknown)(params) : value;
    }
    return { ok: true };
  };

  const withLease = async <T>(
    id: string,
    _flags: Record<string, unknown>,
    _label: string,
    fn: (leaseId: string) => Promise<T>,
  ): Promise<T> => {
    const leaseId = `lease-${++leaseSeq}`;
    calls.push({ method: 'env.acquire', params: { id } });
    try {
      return await fn(leaseId);
    } finally {
      calls.push({ method: 'env.release', params: { id, leaseId } });
    }
  };

  const acquire = async (id: string, flags: Record<string, unknown>) => ({
    id,
    leaseId: `acq-${++leaseSeq}`,
    label: flags.label,
  });

  const handshake = async () => ({
    connected: true,
    compatible: true,
    appVersion: '0.4.0',
    rpcProtocolVersion: 2,
    serverProtocolVersion: 2,
    minCompatibleRpcProtocol: 1,
  });

  const startLeaseRenewer = () => () => {};

  return { calls, call, withLease, acquire, handshake, startLeaseRenewer };
}

async function withMockStdin<T>(text: string, fn: () => Promise<T>): Promise<T> {
  const orig = process.stdin;
  const fake = Readable.from([text]);
  Object.defineProperty(process, 'stdin', { value: fake, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'stdin', { value: orig, configurable: true });
  }
}

async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origErrWrite = process.stderr.write.bind(process.stderr);
  const origLog = console.log;
  const origErr = console.error;
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' ') + '\n');
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' ') + '\n');
  try {
    const result = await fn();
    return { result, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origWrite;
    process.stderr.write = origErrWrite;
    console.log = origLog;
    console.error = origErr;
  }
}

void test('browser CLI 全量动作/读取/高级子命令路由、参数解析与错误码锁死', async () => {
  const rpc = createFakeRpc({
    'browser.navigate': { url: 'https://a.test', navigation: 'navigated' },
    'browser.read': {
      url: 'https://a.test',
      title: 'A',
      text: 'body text',
      links: [{ text: 'Next', href: 'https://a.test/next' }],
      siteNotes: [{ site: 'a.test', content: 'remember' }],
    },
    'browser.readBatch': {
      ok: 1,
      total: 1,
      failed: 0,
      concurrency: 2,
      durationMs: 10,
      items: [{ url: 'https://a.test', ok: true, title: 'A', text: 'hello' }],
    },
    'browser.snapshot': { url: 'https://a.test', compact: '- button "Go" [ref=@1]' },
    'browser.diff': (p: unknown) => {
      const kind = (p as { kind?: string })?.kind;
      return kind === 'screenshot' ? { match: false } : { changed: true };
    },
    'browser.info': { url: 'https://a.test', title: 'A' },
  });

  const cases: Array<{
    argv: string[];
    expectMethod: string;
    expectCode?: number;
    check?: (p: Record<string, unknown>) => void;
  }> = [
    {
      argv: [
        'browser',
        'open',
        'e1',
        'https://a.test',
        '--wait-until=networkidle',
        '--timeout=5000',
        '--no-changes',
        '--no-text',
      ],
      expectMethod: 'browser.navigate',
      check: (p) => {
        assert.equal(p.url, 'https://a.test');
        assert.equal(p.waitUntil, 'networkidle');
        assert.equal(p.timeoutMs, 5000);
        assert.equal(p.includeDelta, false);
        assert.equal(p.includeText, false);
      },
    },
    {
      argv: ['browser', 'open', 'e1', 'https://a.test', '--read', '--outline', '--selector=main'],
      expectMethod: 'browser.read',
      check: (p) => {
        assert.equal(p.outline, true);
        assert.equal(p.selector, 'main');
      },
    },
    { argv: ['browser', 'back', 'e1'], expectMethod: 'browser.goBack' },
    { argv: ['browser', 'forward', 'e1'], expectMethod: 'browser.goForward' },
    {
      argv: ['browser', 'reload', 'e1', '--wait-until=load'],
      expectMethod: 'browser.reload',
      check: (p) => assert.equal(p.waitUntil, 'load'),
    },
    {
      argv: [
        'browser',
        'click',
        'e1',
        '@1',
        '--new-tab',
        '--humanize',
        '--no-wait',
        '--button=right',
        '--auto-dialog=accept',
      ],
      expectMethod: 'browser.click',
      check: (p) => {
        assert.equal(p.newTab, true);
        assert.equal(p.humanize, true);
        assert.equal(p.noWaitAfter, true);
        assert.equal(p.button, 'right');
        assert.equal(p.autoDialog, 'accept');
      },
    },
    {
      argv: ['browser', 'dblclick', 'e1', '@2', '--humanize'],
      expectMethod: 'browser.dblclick',
      check: (p) => assert.equal(p.target, '@2'),
    },
    {
      argv: ['browser', 'hover', 'e1', '@3'],
      expectMethod: 'browser.hover',
      check: (p) => assert.equal(p.target, '@3'),
    },
    {
      argv: ['browser', 'focus', 'e1', '@4'],
      expectMethod: 'browser.focus',
      check: (p) => assert.equal(p.target, '@4'),
    },
    {
      argv: ['browser', 'fill', 'e1', '#email', 'a@b.test', '--submit', '--clear=false'],
      expectMethod: 'browser.fill',
      check: (p) => {
        assert.equal(p.value, 'a@b.test');
        assert.equal(p.submit, true);
        assert.equal(p.clearFirst, false);
      },
    },
    {
      argv: ['browser', 'type', 'e1', '#q', 'hello', '--delay=25'],
      expectMethod: 'browser.keyboardType',
      check: (p) => {
        assert.equal(p.text, 'hello');
        assert.equal(p.delay, 25);
      },
    },
    {
      argv: ['browser', 'press', 'e1', 'Enter'],
      expectMethod: 'browser.press',
      check: (p) => assert.equal(p.key, 'Enter'),
    },
    {
      argv: ['browser', 'press', 'e1', '#q', 'Control+a'],
      expectMethod: 'browser.press',
      check: (p) => {
        assert.equal(p.target, '#q');
        assert.equal(p.chord, 'Control+a');
      },
    },
    {
      argv: ['browser', 'check', 'e1', '#agree'],
      expectMethod: 'browser.check',
      check: (p) => assert.equal(p.target, '#agree'),
    },
    {
      argv: ['browser', 'uncheck', 'e1', '#agree'],
      expectMethod: 'browser.uncheck',
      check: (p) => assert.equal(p.target, '#agree'),
    },
    {
      argv: ['browser', 'select', 'e1', '#lang', 'zh', 'en', '--by=label'],
      expectMethod: 'browser.selectOption',
      check: (p) => {
        assert.deepEqual(p.value, ['zh', 'en']);
        assert.equal(p.by, 'label');
      },
    },
    {
      argv: ['browser', 'drag', 'e1', '#a', '#b', '--placement=after', '--steps=5'],
      expectMethod: 'browser.drag',
      check: (p) => {
        assert.equal(p.source, '#a');
        assert.equal(p.target, '#b');
        assert.equal(p.placement, 'after');
        assert.equal(p.steps, 5);
      },
    },
    {
      argv: ['browser', 'drop', 'e1', '#dz', 'a.txt'],
      expectMethod: 'browser.drop',
      check: (p) => assert.equal((p.paths as string[]).length, 1),
    },
    {
      argv: ['browser', 'scroll', 'e1', 'up', '300'],
      expectMethod: 'browser.mouseWheel',
      check: (p) => {
        assert.equal(p.deltaX, 0);
        assert.equal(p.deltaY, -300);
      },
    },
    {
      argv: ['browser', 'scroll', 'e1', 'left', '120'],
      expectMethod: 'browser.mouseWheel',
      check: (p) => assert.equal(p.deltaX, -120),
    },
    {
      argv: ['browser', 'scrollintoview', 'e1', '#end'],
      expectMethod: 'browser.scrollIntoView',
      check: (p) => assert.equal(p.target, '#end'),
    },
    {
      argv: ['browser', 'upload', 'e1', '#file', 'a.txt'],
      expectMethod: 'browser.setInputFiles',
      check: (p) => assert.equal((p.paths as string[]).length, 1),
    },
    {
      argv: ['browser', 'download', 'e1', 'status', 'd1'],
      expectMethod: 'browser.downloadStatus',
      check: (p) => assert.equal(p.downloadId, 'd1'),
    },
    {
      argv: ['browser', 'download', 'e1', 'save', 'd1', 'out.bin'],
      expectMethod: 'browser.downloadSaveAs',
      check: (p) => assert.ok(String(p.path).endsWith('out.bin')),
    },
    {
      argv: ['browser', 'download', 'e1', 'cancel', 'd1'],
      expectMethod: 'browser.downloadCancel',
      check: (p) => assert.equal(p.downloadId, 'd1'),
    },
    {
      argv: ['browser', 'wait', 'e1', '250'],
      expectMethod: 'browser.waitForTimeout',
      check: (p) => assert.equal(p.ms, 250),
    },
    {
      argv: ['browser', 'wait', 'e1', '--text=Ready'],
      expectMethod: 'browser.waitFor',
      check: (p) => assert.deepEqual(p.predicate, { text: 'Ready' }),
    },
    {
      argv: ['browser', 'wait', 'e1', '--url=/done'],
      expectMethod: 'browser.waitForURL',
      check: (p) => assert.equal(p.matcher, '/done'),
    },
    {
      argv: ['browser', 'wait', 'e1', '--load=networkidle'],
      expectMethod: 'browser.waitForLoadState',
      check: (p) => assert.equal(p.state, 'networkidle'),
    },
    {
      argv: ['browser', 'wait', 'e1', '--fn=()=>true'],
      expectMethod: 'browser.waitForFunction',
      check: (p) => assert.equal(p.fn, '()=>true'),
    },
    {
      argv: ['browser', 'wait', 'e1', '--event=download'],
      expectMethod: 'browser.waitForEvent',
      check: (p) => assert.equal(p.kind, 'download'),
    },
    {
      argv: ['browser', 'wait', 'e1', '#ok', '--state=visible'],
      expectMethod: 'browser.waitForSelector',
      check: (p) => {
        assert.equal(p.target, '#ok');
        assert.equal(p.state, 'visible');
      },
    },
    {
      argv: ['browser', 'dialog', 'e1', 'accept', 'yes'],
      expectMethod: 'browser.acceptDialog',
      check: (p) => assert.equal(p.prompt, 'yes'),
    },
    { argv: ['browser', 'dialog', 'e1', 'dismiss'], expectMethod: 'browser.dismissDialog' },
    {
      argv: ['browser', 'dialog', 'e1', 'policy', 'accept'],
      expectMethod: 'browser.dialogPolicy',
      check: (p) => assert.equal(p.policy, 'accept'),
    },
    {
      argv: ['browser', 'eval', 'e1', 'document.title'],
      expectMethod: 'browser.evaluate',
      check: (p) => assert.equal(p.fn, '() => (document.title)'),
    },
    { argv: ['browser', 'frame', 'e1', 'list'], expectMethod: 'browser.frame.list' },
    {
      argv: ['browser', 'frame', 'e1', 'select', '1'],
      expectMethod: 'browser.frame.select',
      check: (p) => assert.equal(p.target, '1'),
    },
    {
      argv: ['browser', 'pdf', 'e1', 'page.pdf', '--landscape', '--no-background', '--scale=1.2'],
      expectMethod: 'browser.pdf',
      check: (p) => {
        assert.equal(p.landscape, true);
        assert.equal(p.printBackground, false);
        assert.equal(p.scale, 1.2);
      },
    },
    {
      argv: ['browser', 'set', 'e1', 'viewport', '1440', '900', '--dpr=2', '--mobile'],
      expectMethod: 'browser.set',
      check: (p) => assert.deepEqual(p.setting, { kind: 'viewport', width: 1440, height: 900, dpr: 2, mobile: true }),
    },
    {
      argv: ['browser', 'set', 'e1', 'offline', 'off'],
      expectMethod: 'browser.set',
      check: (p) => assert.deepEqual(p.setting, { kind: 'offline', offline: false }),
    },
    {
      argv: ['browser', 'set', 'e1', 'media', 'dark'],
      expectMethod: 'browser.set',
      check: (p) => assert.deepEqual(p.setting, { kind: 'media', colorScheme: 'dark' }),
    },
    {
      argv: ['browser', 'set', 'e1', 'reset'],
      expectMethod: 'browser.set',
      check: (p) => assert.deepEqual(p.setting, { kind: 'reset' }),
    },
    { argv: ['browser', 'webmcp', 'e1', 'list'], expectMethod: 'browser.webmcp.list' },
    {
      argv: ['browser', 'webmcp', 'e1', 'call', 'search', '--args={"q":"x"}'],
      expectMethod: 'browser.webmcp.call',
      check: (p) => {
        assert.equal(p.tool, 'search');
        assert.deepEqual(p.args, { q: 'x' });
      },
    },
    { argv: ['browser', 'vitals', 'e1'], expectMethod: 'browser.vitals' },
    { argv: ['browser', 'a11y', 'e1'], expectMethod: 'browser.a11y' },
    {
      argv: ['browser', 'react', 'e1', '--max-nodes=50'],
      expectMethod: 'browser.react',
      check: (p) => assert.equal(p.maxNodes, 50),
    },
    {
      argv: [
        'browser',
        'snapshot',
        'e1',
        '--interactive',
        '--urls',
        '--boxes',
        '--cursor',
        '--action-marks',
        '--locator',
        '--no-fold',
        '--depth=3',
        '--limit=20',
        '--max-tokens=800',
        '--filter=btn',
        '--viewport',
      ],
      expectMethod: 'browser.snapshot',
      check: (p) => {
        assert.equal(p.scope, 'viewport');
        assert.equal(p.compact, true);
        assert.equal(p.interactiveOnly, true);
        assert.equal(p.maxDepth, 3);
        assert.equal(p.limit, 20);
        assert.equal(p.maxTokens, 800);
        assert.equal(p.noFold, true);
        assert.equal(p.includeStableLocator, true);
      },
    },
    {
      argv: ['browser', 'read', 'e1', 'https://a.test', '--concurrency=2'],
      expectMethod: 'browser.readBatch',
      check: (p) => {
        assert.deepEqual(p.urls, ['https://a.test']);
        assert.equal(p.concurrency, 2);
      },
    },
    {
      argv: ['browser', 'find', 'e1', 'role', 'button', 'text', '--name=Save'],
      expectMethod: 'browser.find',
      check: (p) => {
        assert.equal(p.leaseId, undefined);
        assert.equal(p.name, 'Save');
      },
    },
    {
      argv: ['browser', 'find', 'e1', 'role', 'button', 'click', '--name=Save'],
      expectMethod: 'browser.find',
      check: (p) => assert.equal(typeof p.leaseId, 'string'),
    },
    {
      argv: ['browser', 'get', 'e1', 'attr', '@1', '--attr=href'],
      expectMethod: 'browser.get',
      check: (p) => {
        assert.equal(p.prop, 'attr');
        assert.equal(p.attr, 'href');
      },
    },
    {
      argv: ['browser', 'is', 'e1', 'visible', '@1'],
      expectMethod: 'browser.is',
      check: (p) => {
        assert.equal(p.state, 'visible');
        assert.equal(p.target, '@1');
      },
    },
    {
      argv: ['browser', 'diff', 'e1', 'snapshot', '--interactive'],
      expectMethod: 'browser.diff',
      check: (p) => {
        assert.equal(p.kind, 'snapshot');
        assert.equal(p.interactiveOnly, true);
      },
    },
    {
      argv: ['browser', 'diff', 'e1', 'screenshot', 'a.png', 'b.png', '--threshold=0.1'],
      expectMethod: 'browser.diff',
      expectCode: 1,
    },
    {
      argv: ['browser', 'diff', 'e1', 'urls', 'https://a.test', 'https://b.test', '-i'],
      expectMethod: 'browser.diffUrls',
    },
    { argv: ['browser', 'info', 'e1'], expectMethod: 'browser.info' },
    { argv: ['browser', 'events', 'e1'], expectMethod: 'browser.events' },
    { argv: ['browser', 'console', 'e1'], expectMethod: 'browser.console' },
    { argv: ['browser', 'network', 'e1'], expectMethod: 'browser.network' },
    {
      argv: ['browser', 'screenshot', 'e1', '--format=png', '--full-page', '--base64', '--annotate'],
      expectMethod: 'browser.screenshot',
      check: (p) => {
        assert.equal(p.fullPage, true);
        assert.equal(p.encoding, 'base64');
        assert.equal(p.annotate, true);
      },
    },
    {
      argv: ['browser', 'highlight', 'e1', '#box'],
      expectMethod: 'browser.highlight',
      check: (p) => assert.deepEqual(p.target, { kind: 'selector', selector: '#box' }),
    },
    {
      argv: ['browser', 'detect-login', 'e1', '--space=agent'],
      expectMethod: 'browser.detectLoginFields',
      check: (p) => assert.equal(p.space, 'agent'),
    },
  ];

  // 确保测试覆盖 SUBS.browser 中全部子命令
  const testedSubs = new Set(cases.map((c) => c.argv[1]));
  for (const sub of SUBS.browser) {
    assert.ok(testedSubs.has(sub), `browser 子命令未被测试覆盖: ${sub}`);
  }

  for (const tc of cases) {
    rpc.calls.length = 0;
    const res = await captureOutput(() => runCli(tc.argv, { rpc }));
    assert.equal(res.result, tc.expectCode ?? 0, `argv=${tc.argv.join(' ')} stderr=${res.stderr}`);
    const hit = rpc.calls.find((c) => c.method === tc.expectMethod);
    assert.ok(
      hit,
      `argv=${tc.argv.join(' ')} 未调用 ${tc.expectMethod}，实际: ${rpc.calls.map((c) => c.method).join(',')}`,
    );
    tc.check?.(hit.params as Record<string, unknown>);
  }

  // 紧凑快照走 untrusted 输出，未知子命令与缺参均返回 1
  const compact = await captureOutput(() => runCli(['browser', 'snapshot', 'e1', '--compact'], { rpc }));
  assert.equal(compact.result, 0);
  assert.match(compact.stdout, /button "Go"/);

  const missingClick = await captureOutput(() => runCli(['browser', 'click', 'e1'], { rpc }));
  assert.equal(missingClick.result, 1);
  const badSet = await captureOutput(() => runCli(['browser', 'set', 'e1', 'nope'], { rpc }));
  assert.equal(badSet.result, 1);
  const badDownload = await captureOutput(() => runCli(['browser', 'download', 'e1', 'bogus', 'd1'], { rpc }));
  assert.equal(badDownload.result, 1);
  const unknown = await captureOutput(() => runCli(['browser', '__unknown__', 'e1'], { rpc }));
  assert.equal(unknown.result, 1);
});

void test('runBatchCommand 锁死脚本/JSON 输入、空输入报错与 hardStop 输出', async () => {
  const rpc = createFakeRpc({
    'browser.batch': (p: unknown) => {
      const script = (p as { script?: string }).script ?? '';
      if (script.includes('revoke')) {
        return {
          ok: false,
          hardStop: { code: 'CONTROL_REVOKED', step: 1, completedSteps: 0, message: 'taken over' },
          summary: {
            totalSteps: 1,
            succeededSteps: [],
            failedSteps: [1],
            skippedSteps: [],
            unknownSteps: [],
            stopReason: 'hard-stop',
          },
        };
      }
      return {
        ok: true,
        results: [],
        summary: {
          totalSteps: 1,
          succeededSteps: [1],
          failedSteps: [],
          skippedSteps: [],
          unknownSteps: [],
          stopReason: 'completed',
        },
      };
    },
  });

  const empty = await captureOutput(() =>
    runBatchCommand({
      args: ['batch', 'e1'],
      flags: {},
      asJson: false,
      call: rpc.call,
      readStdin: async () => '   ',
      withLease: rpc.withLease,
    }),
  );
  assert.equal(empty.result, 1);
  assert.match(empty.stderr, /BAD_REQUEST/);

  const jsonRun = await captureOutput(() =>
    runBatchCommand({
      args: ['batch', 'e1'],
      flags: { bail: true },
      asJson: true,
      call: rpc.call,
      readStdin: async () => '[{"cmd":"back"}]',
      withLease: rpc.withLease,
    }),
  );
  assert.equal(jsonRun.result, 0);
  const batchCall = rpc.calls.find((c) => c.method === 'browser.batch');
  assert.ok(batchCall);
  assert.deepEqual((batchCall.params as { steps?: unknown }).steps, [{ cmd: 'back' }]);

  const hardStop = await captureOutput(() =>
    runBatchCommand({
      args: ['batch', 'e1'],
      flags: {},
      asJson: false,
      call: rpc.call,
      readStdin: async () => 'revoke',
      withLease: rpc.withLease,
    }),
  );
  assert.equal(hardStop.result, 1);
  assert.match(hardStop.stdout, /CONTROL_REVOKED/);
});

void test('env CLI 子命令全路由、hibernate 富化提示与参数校验锁死', async () => {
  const rpc = createFakeRpc({
    'env.list': [{ id: 'e1', name: 'E1', status: 'stopped', activeSpaceId: 'person', spaces: [] }],
    'env.hibernate': (p: unknown) => {
      if ((p as { id?: string }).id === 'dirty') {
        throw Object.assign(new Error('ENV_HAS_UNSAVED_EDITS'), { code: 'ENV_HAS_UNSAVED_EDITS', details: {} });
      }
      return { ok: true };
    },
  });

  const statusRes = await captureOutput(() => runCli(['env', 'status'], { rpc }));
  assert.equal(statusRes.result, 0);
  assert.match(statusRes.stdout, /warren CLI/);

  const conflict = await captureOutput(() =>
    runCli(['env', 'hibernate', 'e1', '--idle', '--discard-unsaved'], { rpc }),
  );
  assert.equal(conflict.result, 1);

  const dirty = await captureOutput(() => runCli(['env', 'hibernate', 'dirty'], { rpc }));
  assert.equal(dirty.result, 1);
  assert.match(dirty.stderr, /--discard-unsaved/);

  const emptyUpdate = await captureOutput(() => runCli(['env', 'update', 'e1'], { rpc }));
  assert.equal(emptyUpdate.result, 1);

  const missingGroup = await captureOutput(() => runCli(['env', 'move', 'e1'], { rpc }));
  assert.equal(missingGroup.result, 1);

  const missingReorder = await captureOutput(() => runCli(['env', 'reorder', '--group=g1'], { rpc }));
  assert.equal(missingReorder.result, 1);

  const okCases: Array<[string[], string]> = [
    [['env', 'list'], 'env.list'],
    [['env', 'start', 'e1'], 'env.start'],
    [['env', 'stop', 'e1'], 'env.stop'],
    [['env', 'hibernate', 'e1', '--discard-unsaved'], 'env.hibernate'],
    [['env', 'clear-cache', 'e1'], 'env.clearCache'],
    [['env', 'wake', 'e1'], 'env.wake'],
    [['env', 'remove', 'e1'], 'env.remove'],
    [['env', 'update', 'e1', '--name=New', '--trusted-ca=none', '--headed=false'], 'env.update'],
    [['env', 'select', 'e1'], 'env.select'],
    [['env', 'renew', 'e1', '--lease=l1'], 'env.renew'],
    [['env', 'release', 'e1', '--lease=l1', '--session=s1'], 'env.release'],
    [['env', 'finish', 'e1', '--session=s1', '--lease=l1'], 'env.finish'],
    [['env', 'takeover', 'e1'], 'env.takeover'],
    [['env', 'egress', 'e1'], 'env.egress'],
    [['env', 'doctor', 'e1', '--ports=8080,9222'], 'env.doctor'],
    [['env', 'move', 'e1', '--group=none'], 'env.moveToGroup'],
    [['env', 'reorder', 'e1', 'e2', '--group=g1'], 'env.reorder'],
  ];
  for (const [argv, expected] of okCases) {
    rpc.calls.length = 0;
    const r = await captureOutput(() => runCli(argv, { rpc }));
    assert.equal(r.result, 0, `argv=${argv.join(' ')} stderr=${r.stderr}`);
    assert.ok(
      rpc.calls.some((c) => c.method === expected),
      `${argv.join(' ')} 应调用 ${expected}`,
    );
  }
});

void test('plugin CLI 锁死 secret 防 argv 泄露、fail-closed 校验与全部子命令路由', async () => {
  const plugins = [
    {
      id: 'com.test.demo',
      name: 'Demo',
      version: '1.0.0',
      runtime: 'sandbox',
      status: 'running',
      enabled: true,
      contributes: {
        commands: [
          {
            name: 'ping',
            summary: 'Ping demo',
            inputSchema: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] },
          },
        ],
        settings: [
          { key: 'apiKey', type: 'secret' },
          { key: 'endpoint', type: 'string' },
        ],
      },
    },
  ];
  const rpc = createFakeRpc({
    'plugin.list': plugins,
    'plugin.readSkill': { markdown: '# DEMO' },
  });

  // secret 位置参数必拒 SECRET_ARGV_FORBIDDEN
  const secretLeak = await captureOutput(() =>
    runCli(['plugin', 'config', 'com.test.demo', 'set', 'apiKey', 'plain'], { rpc }),
  );
  assert.equal(secretLeak.result, 1);
  assert.match(secretLeak.stderr, /SECRET_ARGV_FORBIDDEN/);

  // 同时传 --stdin 和位置参数必拒 CLI_BAD_ARGS
  const bothStdin = await captureOutput(() =>
    runCli(['plugin', 'config', 'com.test.demo', 'set', 'apiKey', 'plain', '--stdin'], { rpc }),
  );
  assert.equal(bothStdin.result, 1);
  assert.match(bothStdin.stderr, /CLI_BAD_ARGS/);

  // 非 secret 位置参数允许
  const normalSet = await captureOutput(() =>
    runCli(['plugin', 'config', 'com.test.demo', 'set', 'endpoint', 'https://x.test'], { rpc }),
  );
  assert.equal(normalSet.result, 0);
  assert.equal(rpc.calls.at(-1)?.method, 'plugin.config.set');

  // --stdin 写入 secret
  const stdinSet = await captureOutput(() =>
    withMockStdin('secret-val\n', () =>
      runCli(['plugin', 'config', 'com.test.demo', 'set', 'apiKey', '--stdin'], { rpc }),
    ),
  );
  assert.equal(stdinSet.result, 0);
  assert.deepEqual(rpc.calls.at(-1), {
    method: 'plugin.config.set',
    params: { id: 'com.test.demo', key: 'apiKey', value: 'secret-val' },
  });

  // 未声明设置项 fail-closed
  const undeclared = await captureOutput(() =>
    runCli(['plugin', 'config', 'com.test.demo', 'set', 'unknownKey', 'v'], { rpc }),
  );
  assert.equal(undeclared.result, 1);
  assert.match(undeclared.stderr, /SETTING_NOT_DECLARED/);

  // plugin run --help 打印 schema 且不调用 plugin.run
  rpc.calls.length = 0;
  const runHelp = await captureOutput(() => runCli(['plugin', 'run', 'com.test.demo', 'ping', '--help'], { rpc }));
  assert.equal(runHelp.result, 0);
  assert.match(runHelp.stdout, /inputSchema/);
  assert.ok(!rpc.calls.some((c) => c.method === 'plugin.run'));

  // 其它子命令路由
  const routes: Array<[string[], string]> = [
    [['plugin', 'list'], 'plugin.list'],
    [['plugin', 'install', 'npm:demo-pkg'], 'plugin.install'],
    [['plugin', 'update', 'com.test.demo'], 'plugin.update'],
    [['plugin', 'dev', 'unlink', 'com.test.demo'], 'plugin.devUnlink'],
    [['plugin', 'enable', 'com.test.demo'], 'plugin.enable'],
    [['plugin', 'disable', 'com.test.demo'], 'plugin.disable'],
    [['plugin', 'uninstall', 'com.test.demo', '--purge-data'], 'plugin.uninstall'],
    [['plugin', 'grant', 'com.test.demo', 'environment.read'], 'plugin.grant'],
    [['plugin', 'revoke', 'com.test.demo', 'environment.read'], 'plugin.revoke'],
    [['plugin', 'reload', 'com.test.demo'], 'plugin.reload'],
    [['plugin', 'status', 'com.test.demo'], 'plugin.list'],
    [['plugin', 'logs', 'com.test.demo', '-n=20'], 'plugin.logs'],
    [['plugin', 'commands'], 'plugin.list'],
    [['plugin', 'skill', 'com.test.demo'], 'plugin.readSkill'],
    [['plugin', 'skill-exposure', 'com.test.demo', 'on'], 'plugin.setSkillExposed'],
    [['plugin', 'rpc', 'com.test.demo', 'status', '--input={"a":1}'], 'plugin.rpc'],
  ];
  for (const [argv, expected] of routes) {
    rpc.calls.length = 0;
    const r = await captureOutput(() => runCli(argv, { rpc }));
    assert.equal(r.result, 0, `argv=${argv.join(' ')} stderr=${r.stderr}`);
    assert.ok(
      rpc.calls.some((c) => c.method === expected),
      `${argv.join(' ')} 应调用 ${expected}`,
    );
  }
});

void test('flow 与 exec CLI 锁死核心路由、输出格式与错误片段', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'warren-cli-dispatch-'));
  try {
    const rpc = createFakeRpc({
      'flow.steps': [{ id: 's1r1', method: 'GET', url: 'https://a.test/api' }],
      'flow.list': [{ name: 'f1', site: 'a.test', params: ['q'] }],
      'flow.show': { name: 'f1' },
      'flow.run': { flow: 'f1', count: 1, rows: [{ id: 1, name: 'Alpha' }] },
      'env.acquire': { leaseId: 'exec-l1', leaseExpiresAt: Date.now() + 60_000 },
      'exec.state.get': { state: { count: 1 } },
      'browser.info': { url: 'https://a.test', title: 'A' },
    });

    const outCsv = path.join(dir, 'flow.csv');
    const flowRun = await captureOutput(() =>
      runCli(['flow', 'run', 'e1', 'f1', '--param=q=test', `--out=${outCsv}`, '--json'], { rpc }),
    );
    assert.equal(flowRun.result, 0);
    assert.match(readFileSync(outCsv, 'utf8'), /id,name\n1,Alpha/);

    const saveNoUrl = await captureOutput(() => runCli(['flow', 'save', 'f1'], { rpc }));
    assert.equal(saveNoUrl.result, 1);

    const saveOk = await captureOutput(() =>
      runCli(['flow', 'save', 'f1', 'https://a.test/items?q={{q}}', '--fields=id,name'], { rpc }),
    );
    assert.equal(saveOk.result, 0);
    assert.equal(rpc.calls.at(-1)?.method, 'flow.save');

    const caps = await captureOutput(() => runCli(['exec', '--capabilities'], { rpc }));
    assert.equal(caps.result, 0);
    assert.match(caps.stdout, /page/);

    const execMissing = await captureOutput(() => runCli(['exec'], { rpc }));
    assert.equal(execMissing.result, 1);

    const execOut = path.join(dir, 'exec.jsonl');
    const execOk = await captureOutput(() =>
      withMockStdin('state.count += 1; return [{ ok: state.count }];', () =>
        runCli(['exec', 'e1', `--out=${execOut}`, '--json'], { rpc }),
      ),
    );
    assert.equal(execOk.result, 0);
    assert.equal(readFileSync(execOut, 'utf8').trim(), '{"ok":2}');
    assert.ok(rpc.calls.some((c) => c.method === 'exec.state.set'));
    assert.ok(rpc.calls.some((c) => c.method === 'env.release'));

    const snippet = formatExecErrorSnippet('const a = 1;\nboom();\nconst b = 2;', {
      stack: 'Error: boom\n    at warren-exec.js:2:1',
    });
    assert.match(snippet, />   2 \| boom\(\);/);

    const jsonFile = path.join(dir, 'res.json');
    const meta = writeExecOutputFile(jsonFile, [{ a: 1 }]);
    assert.equal(meta.rows, 1);
    writeFileSync(path.join(dir, 'keep'), 'ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
