import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { parse as parseTld } from 'tldts';
import { openDatabase } from '../src/main/db.ts';
import { createHandlers, dispatchHostCall } from '../src/main/plugins/api/index.ts';
import { PluginApprovalGate } from '../src/main/plugins/approval-gate.ts';
import { currentCaller, runWithPluginContext } from '../src/main/plugins/call-context.ts';
import { SandboxRuntime } from '../src/main/plugins/runtime-sandbox.ts';
import { PluginStorage } from '../src/main/plugins/storage.ts';
import { extractUrlMeta } from '../plugins/account-manager/src/domain-policy.js';
import { classifyCrossOriginError, createCopyTextHelper } from '../plugins/account-manager/ui/origin-clipboard.js';
import {
  isBarePublicSuffix,
  isBoundaryLocalHost,
  parseStrictDomainHost,
  publicSuffixInfoOf,
  registrableDomainOf,
} from '../plugins/account-manager/src/host-parser.js';
import { scoreAccountForTarget } from '../plugins/account-manager/src/matching.js';

const ROOT = path.join(import.meta.dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'account-manager');
const ENV = 'env-w2a-p0';
const SECRET_PW = '[REDACTED]-w2a-pw';
const SECRET_TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const PLAIN_USER = 'w2a-user@example.test';

interface W2aHarnessOptions {
  currentUrl?: () => string;
  detectResult?: () => Record<string, unknown>;
  infoResult?: () => Record<string, unknown>;
  approvalGate?: PluginApprovalGate;
  onFillSecret?: (target: unknown, value: string, opts?: Record<string, unknown>) => void;
  onDetectCall?: () => void;
  onInfoCall?: () => void;
}

async function withW2aPlugin(
  run: (ctx: {
    runtime: SandboxRuntime;
    fills: Array<{ target: unknown; value: string; opts?: Record<string, unknown> }>;
    clicks: Array<{ target: unknown }>;
    approvals: Array<{ actionKind: string; meta?: Record<string, unknown> }>;
    order: string[];
  }) => Promise<void>,
  options: W2aHarnessOptions = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-w2a-p0-'));
  const storage = new PluginStorage({
    dir,
    pluginId: 'com.warren.accounts',
    db: openDatabase(':memory:'),
  });
  const fills: Array<{ target: unknown; value: string; opts?: Record<string, unknown> }> = [];
  const clicks: Array<{ target: unknown }> = [];
  const approvals: Array<{ actionKind: string; meta?: Record<string, unknown> }> = [];
  const order: string[] = [];
  let runtime: SandboxRuntime | undefined;

  try {
    await storage.load();
    const currentUrlFn = options.currentUrl ?? (() => 'https://app.example.test/login');
    const approvalGate =
      options.approvalGate ??
      new PluginApprovalGate({
        isHeadless: () => false,
        openApprovalOverlay: async (req) => {
          order.push('approval');
          approvals.push({
            actionKind: req.actionKind,
            meta: req.unrestrictedFillMeta as Record<string, unknown> | undefined,
          });
          return true;
        },
      });
    const handlers = createHandlers({
      pluginId: 'com.warren.accounts',
      currentEnvironmentId: () => ENV,
      currentCaller,
      require: () => undefined,
      approvalGate,
      manager: {
        get: () => ({ id: ENV, activeSpaceId: 'agent', runtime: { runId: 'run-w2a' } }),
        assertWritable: () => ({ leaseId: 'lease-w2a' }),
        controllerFor: () => ({
          currentUrl: currentUrlFn,
          title: async () => 'W2A Login',
          info: async () => {
            options.onInfoCall?.();
            return options.infoResult
              ? options.infoResult()
              : {
                  url: currentUrlFn(),
                  title: 'W2A Login',
                  loading: false,
                  dialog: null,
                  tab: { id: 'tab-1', index: 0 },
                  env: ENV,
                };
          },
          detectLoginFields: async () => {
            options.onDetectCall?.();
            return options.detectResult
              ? options.detectResult()
              : {
                  url: currentUrlFn(),
                  host: new URL(currentUrlFn()).hostname,
                  step: 'single',
                  hasCaptcha: false,
                  formKind: 'login',
                  fields: {
                    username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
                    password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
                    submit: { kind: 'submit', selector: '#submit', target: '#submit', confidence: 0.9 },
                  },
                  candidates: [],
                };
          },
          handleAutoDialogIfNeeded: async () => undefined,
          assertNoDialog: () => undefined,
          fill: async (target: unknown, value: string, opts?: Record<string, unknown>) => {
            order.push(`fill:${String(target)}`);
            options.onFillSecret?.(target, value, opts);
            fills.push({ target, value, opts });
          },
          click: async (target: unknown) => {
            order.push(`click:${String(target)}`);
            clicks.push({ target });
            return {};
          },
        }),
        withInputContext: async (_id: string, _space: unknown, _tab: unknown, fn: () => Promise<unknown>) => {
          order.push('withInputContext');
          return fn();
        },
      } as never,
      storage,
      settings: { get: () => ({}) } as never,
      descriptors: [],
      record: () => undefined,
      log: () => undefined,
      signal: () => undefined,
      withLease: async (_env, fn) => fn('lease-w2a'),
    });

    const serverCode = await readFile(path.join(PLUGIN_DIR, 'server.js'), 'utf8');
    runtime = new SandboxRuntime({
      pluginId: 'com.warren.accounts',
      entryPath: path.join(PLUGIN_DIR, 'server.js'),
      code: serverCode,
      onHostCall: (callPath, args, context) =>
        runWithPluginContext(
          {
            pluginId: 'com.warren.accounts',
            environmentId: context.environmentId ?? ENV,
            leaseId: context.leaseId,
            caller: context.caller,
          },
          () => dispatchHostCall(handlers, callPath, args),
        ),
      log: () => undefined,
    });
    await runtime.start();
    await run({ runtime, fills, clicks, approvals, order });
  } finally {
    await runtime?.dispose();
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
}

void test('W2A-1: 紧凑 psl-data.js 与 tldts@7.6.10 在 ICANN/Private/通配/异常规则 100% 一致且 VM 冷启动 < 50ms', async () => {
  const pslPath = path.join(PLUGIN_DIR, 'src', 'psl-data.js');
  const pslInfo = await stat(pslPath);
  assert.ok(pslInfo.size <= 150 * 1024, `psl-data.js 体积 ${pslInfo.size} 超出 150 KB`);

  const pslSrc = await readFile(pslPath, 'utf8');
  assert.equal(/\brequire\s*\(/.test(pslSrc), false);
  assert.equal(/\bimport\s*\(/.test(pslSrc), false);

  const checkOut = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'generate-account-psl.mjs'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.match(checkOut, /OK/);

  const samples = [
    'alice.github.io',
    'bob.github.io',
    'sub.alice.github.io',
    'alice.github.io.',
    'github.io',
    'a.vercel.app',
    'b.vercel.app',
    'vercel.app',
    'd123.cloudfront.net',
    'cloudfront.net',
    'my-site.pages.dev',
    'pages.dev',
    'a.co.nz',
    'b.co.nz',
    'co.nz',
    'foo.co.uk',
    'co.uk',
    'example.com',
    'sub.example.com',
    'foo.bar.ck',
    'www.ck',
    'city.kawasaki.jp',
    'foo.kawasaki.jp',
    'sub.city.kawasaki.jp',
    'foo.bar.kawasaki.jp',
    'com',
    'io',
  ];
  for (const host of samples) {
    const clean = host.endsWith('.') ? host.slice(0, -1) : host;
    const expected = parseTld(clean, { allowPrivateDomains: true });
    const actual = publicSuffixInfoOf(host);
    assert.equal(actual.publicSuffix, expected.publicSuffix, `${host} publicSuffix 不一致`);
    assert.equal(actual.domain, expected.domain, `${host} domain 不一致`);
    assert.equal(actual.isIcann, expected.isIcann, `${host} isIcann 不一致`);
    assert.equal(actual.isPrivate, expected.isPrivate, `${host} isPrivate 不一致`);
  }

  // 注册域隔离
  assert.equal(registrableDomainOf('alice.github.io.'), 'alice.github.io');
  assert.notEqual(registrableDomainOf('alice.github.io'), registrableDomainOf('bob.github.io'));
  assert.notEqual(registrableDomainOf('a.vercel.app'), registrableDomainOf('b.vercel.app'));
  assert.notEqual(registrableDomainOf('a.co.nz'), registrableDomainOf('b.co.nz'));
  assert.equal(publicSuffixInfoOf('city.kawasaki.jp').publicSuffix, 'kawasaki.jp');
  assert.equal(registrableDomainOf('city.kawasaki.jp'), 'city.kawasaki.jp');
  assert.equal(publicSuffixInfoOf('foo.bar.ck').publicSuffix, 'bar.ck');
  assert.equal(registrableDomainOf('foo.bar.ck'), 'foo.bar.ck');

  // 裸公共后缀 / 通配公共后缀硬拒；本地/IP/内网单标签主机放行；连点硬拒
  for (const bad of [
    'github.io',
    'github.io.',
    '*.github.io',
    '*.cloudfront.net',
    '*.pages.dev',
    'vercel.app',
    'co.uk',
    '*.com',
    'com',
    'local',
    'internal',
    'alice..github.io',
  ]) {
    assert.equal(isBarePublicSuffix(bad), true, `应判定 ${bad} 为裸公共后缀/非法项`);
    assert.equal(parseStrictDomainHost(bad, 'host'), '', `parseStrictDomainHost 应拒 ${bad}`);
  }
  for (const ok of ['localhost', '127.0.0.1', '127.0.0.1:18901', '[::1]:8080', 'intranet.local:8080', 'intranet']) {
    assert.equal(isBoundaryLocalHost(ok.split(':')[0]!), true, `${ok} 应识别为边界本地/内网主机`);
    assert.equal(isBarePublicSuffix(ok), false, `${ok} 不得被误判为裸公共后缀`);
    assert.ok(parseStrictDomainHost(ok, 'host').length > 0, `${ok} 应被允许写入 allowedHosts`);
  }

  // server.js 在 vm.runInContext 下编译 + 冷启动耗时 < 50ms
  const bundleCode = await readFile(path.join(PLUGIN_DIR, 'server.js'), 'utf8');
  const start = performance.now();
  const sandbox = {
    module: { exports: {} },
    exports: {},
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    crypto: globalThis.crypto,
    globalThis: undefined as unknown,
  };
  sandbox.exports = sandbox.module.exports;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox, { filename: 'plugins/account-manager/server.js' });
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 50, `server.js vm.runInContext 冷启动耗时 ${elapsedMs.toFixed(2)}ms 超过 50ms 预算`);
});

void test('W2A-2: 裸公共后缀双端拒写 + HTTPS→HTTP 降级阻断 + 本地/内网端口隔离', async () => {
  let currentUrl = 'http://demo.test/login';
  await withW2aPlugin(
    async ({ runtime, fills }) => {
      // 裸公共后缀/通配拒绝 create
      for (const bad of [
        { url: 'https://github.io' },
        { url: 'https://vercel.app' },
        { url: 'https://co.uk' },
        { allowedHosts: ['*.github.io'] },
        { allowedHosts: ['*.cloudfront.net'] },
        { allowedHosts: ['*.pages.dev'] },
        { allowedHosts: ['com'] },
        { allowedHosts: ['local'] },
        { allowedHosts: ['internal'] },
      ]) {
        await assert.rejects(
          () => runtime.rpc('create', { name: 'Bad', password: SECRET_PW, ...bad }, { caller: 'ui' }),
          (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
        );
      }

      // HTTPS 账号面对 HTTP 页面：match 标记 protocolDowngrade，autoFill 拒选，fill 抛 PATH_DENIED，UI 可显式确认降级
      const httpsAcc = (await runtime.rpc(
        'create',
        { name: 'Demo HTTPS', url: 'https://demo.test/login', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };
      const downgraded = (await runtime.rpc('match', { url: 'http://demo.test/login' }, { caller: 'agent' })) as {
        matches: Array<{ account: { id: number }; protocolDowngrade?: boolean }>;
      };
      assert.equal(downgraded.matches[0]?.protocolDowngrade, true);
      await assert.rejects(
        () => runtime.rpc('autoFill', { environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_NO_MATCH',
      );
      await assert.rejects(
        () => runtime.rpc('fill', { id: httpsAcc.id, environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
      );
      assert.equal(fills.length, 0);
      await runtime.rpc('fill', { id: httpsAcc.id, environmentId: ENV, allowCrossOriginPage: true }, { caller: 'ui' });
      assert.equal(fills.length, 2);

      // 本地端口隔离：127.0.0.1:18901 ≠ 127.0.0.1:18902；intranet.local:8080 ≠ intranet.local:9090
      fills.length = 0;
      const localAcc = (await runtime.rpc(
        'create',
        { name: 'Local 18901', url: 'http://127.0.0.1:18901/login', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };
      const intranetAcc = (await runtime.rpc(
        'create',
        { name: 'Intranet 8080', allowedHosts: ['intranet.local:8080'], username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };

      currentUrl = 'http://127.0.0.1:18902/login';
      const localMatch = (await runtime.rpc('match', { url: currentUrl }, { caller: 'agent' })) as {
        matches: Array<{ account: { id: number } }>;
      };
      assert.equal(
        localMatch.matches.some((m) => m.account.id === localAcc.id),
        false,
      );
      await assert.rejects(
        () => runtime.rpc('fill', { id: localAcc.id, environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
      );

      currentUrl = 'http://intranet.local:9090/login';
      const intranetMatch = (await runtime.rpc('match', { url: currentUrl }, { caller: 'agent' })) as {
        matches: Array<{ account: { id: number } }>;
      };
      assert.equal(
        intranetMatch.matches.some((m) => m.account.id === intranetAcc.id),
        false,
      );
      await assert.rejects(
        () => runtime.rpc('fill', { id: intranetAcc.id, environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
      );
      assert.equal(fills.length, 0);
    },
    { currentUrl: () => currentUrl },
  );
});

void test('W2A-3: displayAliases 去子串误伤 + unrestricted 不被无 ID autoFill 选中 + 显式单字段 fill 不越界', async () => {
  const shortAliasAccount = {
    id: 1,
    name: 'Short Alias',
    url: 'https://other.example.test/login',
    urls: [],
    allowedHosts: [],
    displayAliases: ['a', 'app', 'git'],
    envIds: [],
    pinned: false,
    useCount: 0,
    lastUsedAt: '',
  };
  assert.equal(scoreAccountForTarget(shortAliasAccount, extractUrlMeta('https://evilgithub.com'), '', '').score, 0);
  assert.equal(
    scoreAccountForTarget(shortAliasAccount, extractUrlMeta('https://my-app-store.example.com'), '', '').score,
    0,
  );
  assert.equal(scoreAccountForTarget(shortAliasAccount, extractUrlMeta('https://alpha.example.com'), '', '').score, 0);

  const exactLabelAccount = {
    ...shortAliasAccount,
    displayAliases: ['acme'],
  };
  assert.ok(scoreAccountForTarget(exactLabelAccount, extractUrlMeta('https://auth.acme.com/login'), '', '').score > 0);

  await withW2aPlugin(async ({ runtime, fills }) => {
    // 1. unrestricted 账号即便有同名别名，无 ID autoFill 绝不自动选中
    await runtime.rpc(
      'create',
      {
        name: 'Unrestricted Alias',
        username: PLAIN_USER,
        password: SECRET_PW,
        displayAliases: ['app.example.test'],
      },
      { caller: 'ui' },
    );
    await assert.rejects(
      () => runtime.rpc('autoFill', { environmentId: ENV }, { caller: 'agent' }),
      (err: Error & { code?: string }) => err.code === 'ACCOUNT_NO_MATCH',
    );

    // 2. 显式单字段 fill({ fields: { username: '#u' } }) 只填 username，绝不越界探测填入 password/totp
    const restricted = (await runtime.rpc(
      'create',
      {
        name: 'Single Field Test',
        url: 'https://app.example.test/login',
        username: PLAIN_USER,
        password: SECRET_PW,
        totpSecret: SECRET_TOTP,
      },
      { caller: 'ui' },
    )) as { id: number };
    const singleRes = (await runtime.rpc(
      'fill',
      { id: restricted.id, environmentId: ENV, fields: { username: '#u' } },
      { caller: 'agent' },
    )) as { filled: string[] };
    assert.deepEqual(singleRes.filled, ['username']);
    assert.equal(fills.length, 1);
    assert.equal(fills[0]!.target, '#u');
  });
});

void test('W2A-4: unrestrictedBatchId 同次 fill 仅弹 1 次审批 + hasCaptcha/formKind/sandbox/Agent豁免硬门', async () => {
  let detectedPayload: Record<string, unknown> = {
    url: 'https://app.example.test/login',
    host: 'app.example.test',
    step: 'single',
    hasCaptcha: false,
    formKind: 'login',
    fields: {
      username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
      password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
      submit: { kind: 'submit', selector: '#submit', target: '#submit', confidence: 0.9 },
    },
    candidates: [],
  };

  await withW2aPlugin(
    async ({ runtime, fills, clicks, approvals }) => {
      const unrestricted = (await runtime.rpc(
        'create',
        { name: 'Unrestricted Batch', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };

      // 1. 同次 fill 连填 username + password，仅触发 1 次 OverlayHost account.unrestrictedFill 审批
      const batchRes = (await runtime.rpc(
        'fill',
        { id: unrestricted.id, environmentId: ENV },
        { caller: 'agent' },
      )) as { filled: string[] };
      assert.deepEqual(batchRes.filled, ['username', 'password']);
      assert.equal(fills.length, 2);
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0]!.actionKind, 'account.unrestrictedFill');

      // 2. Agent 传 allowCrossOrigin / allowCrossOriginPage / allowCrossOriginFrame 一律 fail-closed 抛 PATH_DENIED
      for (const badOverride of [
        { allowCrossOrigin: true },
        { allowCrossOriginPage: true },
        { allowCrossOriginFrame: true },
      ]) {
        await assert.rejects(
          () => runtime.rpc('fill', { id: unrestricted.id, environmentId: ENV, ...badOverride }, { caller: 'agent' }),
          (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
        );
      }

      // 3. hasCaptcha: true 抑制 submit 并返回 pausedReason: 'captcha'
      const restricted = (await runtime.rpc(
        'create',
        { name: 'Captcha Site', url: 'https://app.example.test/login', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };
      detectedPayload = { ...detectedPayload, hasCaptcha: true, captchaKind: 'turnstile' };
      const capRes = (await runtime.rpc(
        'fill',
        { id: restricted.id, environmentId: ENV, submit: true },
        { caller: 'agent' },
      )) as { submitted?: boolean; hasCaptcha?: boolean; captchaKind?: string; pausedReason?: string };
      assert.equal(capRes.submitted, false);
      assert.equal(capRes.hasCaptcha, true);
      assert.equal(capRes.captchaKind, 'turnstile');
      assert.equal(capRes.pausedReason, 'captcha');
      assert.equal(clicks.length, 0);

      // 4. formKind: 'signup' | 'change-password' 阻断 autoFill
      for (const formKind of ['signup', 'change-password']) {
        detectedPayload = { ...detectedPayload, hasCaptcha: false, formKind };
        await assert.rejects(
          () => runtime.rpc('autoFill', { id: restricted.id, environmentId: ENV }, { caller: 'agent' }),
          (err: Error & { code?: string }) => err.code === 'ACCOUNT_FORM_NOT_LOGIN',
        );
      }

      // 5. sandbox iframe 字段抛 SANDBOX_FRAME_DENIED
      detectedPayload = {
        ...detectedPayload,
        formKind: 'login',
        hasCaptcha: false,
        fields: {
          password: {
            kind: 'password',
            selector: '#p',
            target: '#p',
            confidence: 0.95,
            isSandboxed: true,
          },
        },
      };
      await assert.rejects(
        () => runtime.rpc('fill', { id: restricted.id, environmentId: ENV }, { caller: 'ui' }),
        (err: Error & { code?: string }) => err.code === 'SANDBOX_FRAME_DENIED',
      );
    },
    { detectResult: () => detectedPayload },
  );
});

void test('W2A-5: TOTP remainingSeconds <= 2 时在审批与 fillSecret 前等待新周期并复核 origin/pageKey', async () => {
  // 使用 period=2s 的真实 otpauth://totp 配置，保证子进程 SandboxRuntime 内 remainingSeconds 100% <= 2，
  // 用真实时钟验证等待翻页在 OD-2 审批与首次 fillSecret 之前发生，并在等待后复核 browser.info。
  const callsBeforeFill: number[] = [];
  let approvalCount = 0;
  let approvalTime = 0;
  let fillTime = 0;
  const startWall = performance.now();

  await withW2aPlugin(
    async ({ runtime, fills }) => {
      const acc = (await runtime.rpc(
        'create',
        {
          name: 'TOTP Rollover',
          username: PLAIN_USER,
          password: SECRET_PW,
          totpSecret: `otpauth://totp/W2A:rollover?secret=${SECRET_TOTP}&algorithm=SHA1&digits=6&period=2`,
        },
        { caller: 'ui' },
      )) as { id: number };
      const res = (await runtime.rpc('fill', { id: acc.id, environmentId: ENV }, { caller: 'agent' })) as {
        filled: string[];
      };
      assert.deepEqual(res.filled, ['username', 'password', 'totp']);
      assert.equal(approvalCount, 1);
      assert.equal(fills.length, 3);
      const elapsed = performance.now() - startWall;
      assert.ok(elapsed >= 1_000, `应在剩余 <= 2s 时前置等待新周期，实际耗时 ${elapsed.toFixed(0)}ms`);
      assert.ok(approvalTime > 0 && fillTime >= approvalTime, '审批应在等待结束后、首次 fillSecret 之前触发');
      assert.ok(callsBeforeFill.length >= 1, '等待新周期后应复核 browser.info');
    },
    {
      detectResult: () => ({
        url: 'https://app.example.test/login',
        host: 'app.example.test',
        step: 'single',
        fields: {
          username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
          password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
          totp: { kind: 'totp', selector: '#otp', target: '#otp', confidence: 0.9 },
        },
        candidates: [],
      }),
      onInfoCall: () => {
        callsBeforeFill.push(performance.now());
      },
      approvalGate: new PluginApprovalGate({
        isHeadless: () => false,
        openApprovalOverlay: async () => {
          approvalCount += 1;
          approvalTime = performance.now();
          return true;
        },
      }),
      onFillSecret: () => {
        if (!fillTime) fillTime = performance.now();
      },
    },
  );
});

void test('W2A-6: 多 extraFields 同批单次审批 + 二次重放拦截 + 默认端口隔离 + readOnlyAntiAutofill 透传 + UI 细节', async () => {
  // 1) 多 extraFields（tenant + org）+ username + password 同次 fill 仅 1 次审批，重放 extra:tenant 触发第 2 次审批
  await withW2aPlugin(
    async ({ runtime, fills, approvals }) => {
      const multiAcc = (await runtime.rpc(
        'create',
        {
          name: 'Multi Extra Unrestricted',
          username: PLAIN_USER,
          password: SECRET_PW,
          extraFields: { tenant: 'acme', org: 'eng' },
        },
        { caller: 'ui' },
      )) as { id: number };
      const res = (await runtime.rpc(
        'fill',
        {
          id: multiAcc.id,
          environmentId: ENV,
          fields: { username: '#u', password: '#p', tenant: '#tenant', org: '#org' },
        },
        { caller: 'agent' },
      )) as { filled: string[] };
      assert.deepEqual(res.filled, ['username', 'password', 'tenant', 'org']);
      assert.equal(fills.length, 4);
      assert.equal(approvals.length, 1, '同批 2+ 个 extraFields + username + password 必须仅触发 1 次审批');

      // 再次调用 fill（模拟重放 extra:tenant）必须触发第 2 次审批
      await runtime.rpc(
        'fill',
        { id: multiAcc.id, environmentId: ENV, fields: { tenant: '#tenant' } },
        { caller: 'agent' },
      );
      assert.equal(approvals.length, 2, '二次重放 extra:tenant 必须触发第二次审批');

      // 2) 默认端口隔离：http://127.0.0.1/login 不应匹配 http://127.0.0.1:18902/login
      const defaultPortAcc = (await runtime.rpc(
        'create',
        { name: 'Local Default 80', url: 'http://127.0.0.1/login', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };
      const mismatch = (await runtime.rpc('match', { url: 'http://127.0.0.1:18902/login' }, { caller: 'agent' })) as {
        matches: Array<{ account: { id: number } }>;
      };
      assert.equal(
        mismatch.matches.some((m) => m.account.id === defaultPortAcc.id),
        false,
        'http://127.0.0.1/login 不得误匹配 :18902',
      );

      // 3) 保存 selectors.password / selectors.totp 时仍透传 readOnlyAntiAutofill
      fills.length = 0;
      const savedSelAcc = (await runtime.rpc(
        'create',
        {
          name: 'Saved Selector ReadOnly',
          url: 'https://app.example.test/login',
          username: PLAIN_USER,
          password: SECRET_PW,
          selectors: { password: '#saved-pw' },
        },
        { caller: 'ui' },
      )) as { id: number };
      await runtime.rpc('fill', { id: savedSelAcc.id, environmentId: ENV }, { caller: 'agent' });
      const pwCall = fills.find((f) => f.target === '#saved-pw');
      assert.ok(pwCall);
      assert.equal(pwCall.opts?.readOnlyAntiAutofill, true, '保存选择器时仍应透传 readOnlyAntiAutofill');
    },
    {
      detectResult: () => ({
        url: 'https://app.example.test/login',
        host: 'app.example.test',
        step: 'single',
        fields: {
          username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
          password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95, readOnlyAntiAutofill: true },
        },
        candidates: [],
      }),
    },
  );

  // 4) S1-P2-1: classifyCrossOriginError 对 ACCOUNT_INVALID_DOMAIN 返回 canOverride: false
  const invalidCls = classifyCrossOriginError({ code: 'ACCOUNT_INVALID_DOMAIN', message: 'invalid domain' });
  assert.equal(invalidCls?.canOverride, false);

  // 5) S2-P2-5: 非敏感 copyText 主动取消敏感剪贴板清零定时器
  let clip = '';
  const fakeClipboard = {
    writeText: async (text: string) => {
      clip = text;
    },
    readText: async () => clip,
  };
  const copy = createCopyTextHelper({ notify: () => undefined });
  await copy('same-text', '密码', { sensitive: true, clearAfterMs: 80, clipboard: fakeClipboard });
  await copy('same-text', 'URL', { sensitive: false, clipboard: fakeClipboard });
  await new Promise((r) => setTimeout(r, 130));
  assert.equal(clip, 'same-text', '非敏感复制后应取消前序敏感剪贴板定时器');
});
