import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeDatabases, openDatabase } from '../src/main/db.ts';
import { fillSecretInto } from '../src/main/browser/fill-secret.ts';
import { PluginApprovalGate } from '../src/main/plugins/approval-gate.ts';
import { createHandlers, dispatchHostCall } from '../src/main/plugins/api/index.ts';
import { currentCaller, runWithPluginContext } from '../src/main/plugins/call-context.ts';
import { SandboxRuntime } from '../src/main/plugins/runtime-sandbox.ts';
import { PluginStorage } from '../src/main/plugins/storage.ts';

const ROOT = path.join(import.meta.dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'account-manager');
const ENV = 'env-trust-matrix';
const SECRET_PW = 'pw-[REDACTED]-trust-matrix';
const SECRET_EXTRA = 'extra-[REDACTED]-tenant';
const SECRET_TOTP = 'JBSWY3DPEHPK3PXP';
const PLAIN_USER = 'operator-trust@example.test';
const URL_QUERY_TOKEN = 'tok-[REDACTED]-query';

interface RecordedFill {
  space: 'person' | 'agent';
  target: unknown;
  value: string;
}

interface RecordedEvent {
  type: string;
  message: string;
  actor?: string;
}

interface RecordedLog {
  level: string;
  message: string;
}

interface PublicAccount {
  id: number;
  name: string;
  url: string;
  urls: string[];
  username?: string;
  usernameHint: string;
  hasPassword: boolean;
  hasTotp: boolean;
  extraFieldKeys: string[];
  allowedHosts: string[];
  allowedDomains: string[];
  domainRestriction: 'unrestricted' | 'restricted' | 'invalid';
}

interface HarnessOptions {
  currentUrl?: () => string;
  detectUrl?: () => string;
  onBeforeFill?: (space: 'person' | 'agent') => void;
  onHandleDialog?: (space: 'person' | 'agent') => Promise<void> | void;
  onWithInputContext?: (space: 'person' | 'agent') => Promise<void> | void;
  approvalGate?: PluginApprovalGate;
}

async function withTrustHarness(
  run: (ctx: {
    runtime: SandboxRuntime;
    storage: PluginStorage;
    fills: RecordedFill[];
    events: RecordedEvent[];
    logs: RecordedLog[];
  }) => Promise<void>,
  options: HarnessOptions = {},
): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-f21-trust-'));
  const storage = new PluginStorage({
    dir,
    pluginId: 'com.warren.accounts',
    db: openDatabase(':memory:'),
  });
  const fills: RecordedFill[] = [];
  const events: RecordedEvent[] = [];
  const logs: RecordedLog[] = [];
  let runtime: SandboxRuntime | undefined;

  try {
    await storage.load();
    const currentUrlFn = options.currentUrl ?? (() => 'https://allowed.example.test/login');
    const detectUrlFn = options.detectUrl ?? currentUrlFn;

    const handlers = createHandlers({
      pluginId: 'com.warren.accounts',
      currentEnvironmentId: () => ENV,
      currentCaller,
      require: () => undefined,
      approvalGate: options.approvalGate,
      manager: {
        get: () => ({ id: ENV, activeSpaceId: 'person' }),
        assertWritable: () => ({ leaseId: 'lease-f21' }),
        controllerFor: (_id: string, _tab?: unknown, space: 'person' | 'agent' = 'agent') => ({
          currentUrl: currentUrlFn,
          title: async () => 'Trust Login',
          info: async () => ({
            url: currentUrlFn(),
            title: 'Trust Login',
            loading: false,
            dialog: null,
            tab: { id: 'tab-1', index: 0 },
            env: ENV,
          }),
          detectLoginFields: async () => {
            const url = detectUrlFn();
            let host = '';
            try {
              host = new URL(url).hostname;
            } catch {
              host = '';
            }
            return {
              url,
              host,
              step: 'single',
              fields: {
                username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
                password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
              },
              candidates: [],
            };
          },
          handleAutoDialogIfNeeded: async () => {
            await options.onHandleDialog?.(space);
          },
          assertNoDialog: () => undefined,
          fill: async (target: unknown, value: string) => {
            options.onBeforeFill?.(space);
            fills.push({ space, target, value });
          },
          click: async () => ({}),
        }),
        withInputContext: async (_id: string, space: 'person' | 'agent', _tab: unknown, fn: () => Promise<unknown>) => {
          await options.onWithInputContext?.(space);
          return fn();
        },
      } as never,
      storage,
      settings: { get: () => ({}) } as never,
      descriptors: [],
      record: (type, message, actor) => {
        events.push({ type, message, actor });
      },
      log: (level, message) => {
        logs.push({ level, message });
      },
      signal: () => undefined,
      withLease: async (_env, fn) => fn('lease-f21'),
    });

    runtime = new SandboxRuntime({
      pluginId: 'com.warren.accounts',
      entryPath: path.join(PLUGIN_DIR, 'server.js'),
      code: await readFile(path.join(PLUGIN_DIR, 'server.js'), 'utf8'),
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
      log: (level, message) => {
        logs.push({ level, message });
      },
    });
    await runtime.start();
    await run({ runtime, storage, fills, events, logs });
  } finally {
    await runtime?.dispose();
    storage.close();
    closeDatabases();
    await rm(dir, { recursive: true, force: true });
  }
}

function assertNoSecretLeak(serialized: string, label: string, includeQueryToken = false): void {
  const needles = includeQueryToken
    ? [SECRET_PW, SECRET_EXTRA, SECRET_TOTP, PLAIN_USER, URL_QUERY_TOKEN]
    : [SECRET_PW, SECRET_EXTRA, SECRET_TOTP, PLAIN_USER];
  for (const needle of needles) {
    assert.equal(serialized.includes(needle), false, `${label} 禁止回显敏感值: ${needle}`);
  }
}

test('F21 域名三态与非法域名防静默退化：create / update / importAccounts 与历史脏行', async () => {
  await withTrustHarness(async ({ runtime, storage, fills, events, logs }) => {
    // 1. 真未配置域名 -> unrestricted，公开投影显式标注
    const unrestrictedRes = (await runtime.rpc(
      'create',
      {
        name: '未绑域名测试账号',
        url: '',
        urls: [],
        allowedHosts: [],
        username: PLAIN_USER,
        password: SECRET_PW,
        totpSecret: SECRET_TOTP,
        extraFields: { tenant: SECRET_EXTRA },
      },
      { caller: 'ui' },
    )) as { id: number; accounts: PublicAccount[] };
    const unrestricted = unrestrictedRes.accounts.find((a) => a.id === unrestrictedRes.id)!;
    assert.equal(unrestricted.domainRestriction, 'unrestricted');
    assert.deepEqual(unrestricted.allowedDomains, []);

    // 2. 有效配置（含 *.sub.example.test 规范化）-> restricted
    const restrictedRes = (await runtime.rpc(
      'create',
      {
        name: '受限测试账号',
        url: `https://allowed.example.test/login?token=${URL_QUERY_TOKEN}`,
        urls: ['https://sso.example.test/oauth'],
        allowedHosts: ['*.sub.example.test'],
        username: PLAIN_USER,
        password: SECRET_PW,
      },
      { caller: 'ui' },
    )) as { id: number; accounts: PublicAccount[] };
    const restricted = restrictedRes.accounts.find((a) => a.id === restrictedRes.id)!;
    assert.equal(restricted.domainRestriction, 'restricted');
    assert.deepEqual(restricted.allowedDomains, ['allowed.example.test', 'sso.example.test', 'sub.example.test']);

    // 3. 非法域名输入：create 一律抛 ACCOUNT_INVALID_DOMAIN，禁止静默过滤成 []
    const invalidCreates: Array<Record<string, unknown>> = [
      { url: 'not a valid host///' },
      { url: 'http://' },
      { url: '*' },
      { url: 'javascript:alert(1)' },
      { url: 'evil.example.test\n' },
      { url: `https://ok.example.test/login?pw=${SECRET_PW} invalid` },
      { urls: ['https://ok.example.test', 'http://'] },
      { urls: ['   '] },
      { allowedHosts: ['*'] },
      { allowedHosts: ['*.com'] },
      { allowedHosts: ['*.*'] },
      { allowedHosts: ['allowed.example.test', 'not a valid host///'] },
      { allowedHosts: ['999.999.999.999'] },
      { allowedHosts: ['example.test:99999'] },
      { allowedHosts: ['a b.example.test'] },
      { allowedHosts: [''] },
    ];
    for (const badFields of invalidCreates) {
      await assert.rejects(
        () =>
          runtime.rpc(
            'create',
            { name: 'Bad Domain', username: PLAIN_USER, password: SECRET_PW, ...badFields },
            { caller: 'agent' },
          ),
        (err: Error & { code?: string }) => {
          assert.equal(
            err.code,
            'ACCOUNT_INVALID_DOMAIN',
            `输入 ${JSON.stringify(badFields)} 应报 ACCOUNT_INVALID_DOMAIN`,
          );
          assertNoSecretLeak(`${err.message}\n${err.stack ?? ''}`, 'create 非法域名报错', true);
          return true;
        },
      );
    }

    // 4. update 传入非法域名必须拒绝且完整保留原规则
    await assert.rejects(
      () =>
        runtime.rpc(
          'update',
          {
            id: restricted.id,
            url: 'not a valid host///',
            allowedHosts: ['*'],
          },
          { caller: 'agent' },
        ),
      (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
    );
    const afterBadUpdate = (await runtime.rpc('get', { id: restricted.id }, { caller: 'agent' })) as {
      account: PublicAccount;
    };
    assert.equal(afterBadUpdate.account.domainRestriction, 'restricted');
    assert.deepEqual(afterBadUpdate.account.allowedDomains, [
      'allowed.example.test',
      'sso.example.test',
      'sub.example.test',
    ]);
    assertNoSecretLeak(JSON.stringify(afterBadUpdate), 'agent get');

    // 5. OD-4 域名锁死：Agent 调用 update 修改/清空/放宽绑定域名一律硬拒 ACCOUNT_UI_ONLY；UI 通道可正常修改
    events.length = 0;
    logs.length = 0;
    await assert.rejects(
      () =>
        runtime.rpc(
          'update',
          {
            id: restricted.id,
            url: `https://next.example.test/login?secret=${URL_QUERY_TOKEN}`,
            allowedHosts: ['next.example.test'],
          },
          { caller: 'agent' },
        ),
      (err: Error & { code?: string }) => err.code === 'ACCOUNT_UI_ONLY',
    );
    await runtime.rpc(
      'update',
      {
        id: restricted.id,
        url: `https://next.example.test/login?secret=${URL_QUERY_TOKEN}`,
        allowedHosts: ['next.example.test'],
      },
      { caller: 'ui' },
    );
    const uiUpdated = (await runtime.rpc('get', { id: restricted.id }, { caller: 'agent' })) as {
      account: PublicAccount;
    };
    assert.equal(uiUpdated.account.domainRestriction, 'restricted');
    assert.deepEqual(uiUpdated.account.allowedDomains, ['next.example.test', 'sso.example.test']);
    assertNoSecretLeak(JSON.stringify(events), 'domainUpdated 审计事件', true);
    assertNoSecretLeak(JSON.stringify(logs), 'domainUpdated 日志', true);

    // 5b. Agent 仅修改非域名字段时不产生噪音 account.domainUpdated 审计事件
    events.length = 0;
    await runtime.rpc('update', { id: restricted.id, note: '仅改备注' }, { caller: 'agent' });
    assert.equal(
      events.some((ev) => ev.type === 'plugin.com.warren.accounts.account.domainUpdated'),
      false,
      '未触碰域名字段时不应记录 plugin.com.warren.accounts.account.domainUpdated',
    );

    // 6. importAccounts（新增 + overwrite，仅 UI 通道）遇到非法域名回滚且保留既有记录；Agent 通道严禁 overwrite
    await assert.rejects(
      () =>
        runtime.rpc(
          'importAccounts',
          {
            format: 'json',
            strategy: 'overwrite',
            content: [
              {
                name: '受限测试账号',
                url: 'https://next.example.test/login',
                username: PLAIN_USER,
                password: SECRET_PW,
                allowedHosts: ['attacker.example'],
                matchMode: 'baseDomain',
              },
            ],
          },
          { caller: 'agent' },
        ),
      (err: Error & { code?: string }) => err.code === 'ACCOUNT_UI_ONLY',
    );
    const afterAgentOverwrite = (await runtime.rpc('get', { id: restricted.id }, { caller: 'agent' })) as {
      account: PublicAccount;
    };
    assert.deepEqual(afterAgentOverwrite.account.allowedDomains, ['next.example.test', 'sso.example.test']);
    assert.equal(afterAgentOverwrite.account.domainRestriction, 'restricted');

    const importRes = (await runtime.rpc(
      'importAccounts',
      {
        format: 'json',
        strategy: 'overwrite',
        content: [
          {
            name: 'Bad Overwrite',
            url: 'https://next.example.test/login',
            username: PLAIN_USER,
            password: SECRET_PW,
            allowedHosts: ['*'],
          },
          {
            name: 'Bad New',
            url: 'http://',
            username: 'other@example.test',
            password: SECRET_PW,
          },
        ],
      },
      { caller: 'ui' },
    )) as { imported: number; updated: number; failed: number; errors: Array<{ code?: string }> };
    assert.equal(importRes.imported, 0);
    assert.equal(importRes.updated, 0);
    assert.equal(importRes.failed, 2);
    assert.deepEqual(
      importRes.errors.map((e) => e.code),
      ['ACCOUNT_INVALID_DOMAIN', 'ACCOUNT_INVALID_DOMAIN'],
    );
    const preserved = (await runtime.rpc('get', { id: restricted.id }, { caller: 'agent' })) as {
      account: PublicAccount;
    };
    assert.equal(preserved.account.domainRestriction, 'restricted');
    assert.deepEqual(preserved.account.allowedDomains, ['next.example.test', 'sso.example.test']);

    // 7. 历史脏数据行（url 非法 / allowed_hosts 含 * / urls 损坏 JSON）：标为 invalid 且阻断 fill/autoFill
    const now = new Date().toISOString();
    const dirtyRows: Array<[string, string, string, string]> = [
      ['DirtyUrl', 'not a valid host///', '[]', '[]'],
      ['DirtyHost', 'https://allowed.example.test', '[]', '["*"]'],
      ['CorruptJson', '', 'not-json', '[]'],
    ];
    for (const [name, url, urls, allowedHosts] of dirtyRows) {
      storage
        .db()
        .prepare(
          `INSERT INTO accounts (name, url, urls, allowed_hosts, username, password, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(name, url, urls, allowedHosts, PLAIN_USER, SECRET_PW, now, now);
    }
    const allList = (await runtime.rpc('list', {}, { caller: 'agent' })) as { accounts: PublicAccount[] };
    for (const [name] of dirtyRows) {
      const dirty = allList.accounts.find((a) => a.name === name)!;
      assert.equal(dirty.domainRestriction, 'invalid', `${name} 应标为 invalid`);
      await assert.rejects(
        () =>
          runtime.rpc(
            'fill',
            { id: dirty.id, environmentId: ENV, fields: { password: '#p' }, allowCrossOrigin: true },
            { caller: 'ui' },
          ),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
      );
      await assert.rejects(
        () => runtime.rpc('autoFill', { id: dirty.id, environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
      );
    }
    assert.equal(fills.length, 0, '脏域名行阻断期间不得有任何输入落盘');
  });
});

test('F21 三维权限矩阵：{域名状态 × TOCTOU} × {ui, agent, 伪造 input.caller=ui} × {person, agent}', async () => {
  let activeUrl = 'https://allowed.example.test/login';
  let detectUrlOverride: string | null = null;
  let jumpOnDialogTo: string | null = null;
  const approvalRequests: string[] = [];
  const approvalGate = new PluginApprovalGate({
    isHeadless: () => false,
    openApprovalOverlay: async (req) => {
      approvalRequests.push(req.actionKind);
      return true;
    },
  });

  await withTrustHarness(
    async ({ runtime, storage, fills, events, logs }) => {
      const unrestrictedId = (
        (await runtime.rpc(
          'create',
          { name: 'Unrestricted', username: PLAIN_USER, password: SECRET_PW },
          { caller: 'ui' },
        )) as { id: number }
      ).id;
      const restrictedId = (
        (await runtime.rpc(
          'create',
          {
            name: 'Restricted',
            url: 'https://allowed.example.test/login',
            username: PLAIN_USER,
            password: SECRET_PW,
            totpSecret: SECRET_TOTP,
            extraFields: { token: SECRET_EXTRA },
          },
          { caller: 'ui' },
        )) as { id: number }
      ).id;

      const now = new Date().toISOString();
      const dirtyId = Number(
        storage
          .db()
          .prepare(
            `INSERT INTO accounts (name, url, urls, allowed_hosts, username, password, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('Dirty', 'http://', '[]', '["*"]', PLAIN_USER, SECRET_PW, now, now).lastInsertRowid,
      );

      // 三维组合表：覆盖 6 种页面/域名场景 × 3 种身份（含伪造 input.caller='ui'）× 2 个空间 = 36 组断言
      const callers: Array<{ label: string; ctxCaller: 'ui' | 'agent'; spoofInputCaller?: 'ui' }> = [
        { label: 'ui', ctxCaller: 'ui' },
        { label: 'agent', ctxCaller: 'agent' },
        { label: 'spoofed-agent', ctxCaller: 'agent', spoofInputCaller: 'ui' },
      ];
      const spaces: Array<'person' | 'agent'> = ['person', 'agent'];
      const scenarios: Array<{
        name: string;
        accountId: number;
        setup: () => void;
        expectedCode: (isUi: boolean, space: 'person' | 'agent') => string | null;
      }> = [
        {
          name: '空域名绑定(unrestricted)',
          accountId: unrestrictedId,
          setup: () => {
            activeUrl = 'https://allowed.example.test/login';
            detectUrlOverride = null;
            jumpOnDialogTo = null;
          },
          expectedCode: (isUi, space) => (!isUi && space === 'person' ? 'SPACE_FORBIDDEN' : null),
        },
        {
          name: '合法匹配域名(restricted-match)',
          accountId: restrictedId,
          setup: () => {
            activeUrl = 'https://allowed.example.test/login';
            detectUrlOverride = null;
            jumpOnDialogTo = null;
          },
          expectedCode: (isUi, space) => (!isUi && space === 'person' ? 'SPACE_FORBIDDEN' : null),
        },
        {
          name: '域名不匹配(restricted-mismatch)',
          accountId: restrictedId,
          setup: () => {
            activeUrl = 'https://evil.example.test/login';
            detectUrlOverride = null;
            jumpOnDialogTo = null;
          },
          expectedCode: (isUi, space) => (!isUi && space === 'person' ? 'SPACE_FORBIDDEN' : 'PATH_DENIED'),
        },
        {
          name: '历史脏域名行(invalid)',
          accountId: dirtyId,
          setup: () => {
            activeUrl = 'https://allowed.example.test/login';
            detectUrlOverride = null;
            jumpOnDialogTo = null;
          },
          expectedCode: (isUi, space) => (!isUi && space === 'person' ? 'SPACE_FORBIDDEN' : 'ACCOUNT_INVALID_DOMAIN'),
        },
        {
          name: '探测后填充前跨源跳变(TOCTOU-pre-fill)',
          accountId: restrictedId,
          setup: () => {
            detectUrlOverride = 'https://allowed.example.test/login';
            activeUrl = 'https://attacker.example.test/phish';
            jumpOnDialogTo = null;
          },
          expectedCode: (isUi, space) => (!isUi && space === 'person' ? 'SPACE_FORBIDDEN' : 'PATH_DENIED'),
        },
        {
          name: '弹窗处理间隙跨源跳变(TOCTOU-in-context)',
          accountId: unrestrictedId,
          setup: () => {
            activeUrl = 'https://allowed.example.test/login';
            detectUrlOverride = 'https://allowed.example.test/login';
            jumpOnDialogTo = 'https://other-origin.example.test/hijack';
          },
          expectedCode: (isUi, space) => (!isUi && space === 'person' ? 'SPACE_FORBIDDEN' : 'PATH_DENIED'),
        },
      ];

      for (const scenario of scenarios) {
        for (const callerCase of callers) {
          for (const space of spaces) {
            scenario.setup();
            const fillsBefore = fills.length;
            const isUi = callerCase.ctxCaller === 'ui';
            const expected = scenario.expectedCode(isUi, space);
            const inputPayload: Record<string, unknown> = {
              id: scenario.accountId,
              environmentId: ENV,
              space,
              ...(callerCase.spoofInputCaller ? { caller: callerCase.spoofInputCaller } : {}),
            };
            const caseLabel = `${scenario.name} × ${callerCase.label} × ${space}`;

            if (expected === null) {
              const res = await runtime.rpc('fill', inputPayload, { caller: callerCase.ctxCaller });
              assert.deepEqual((res as { filled: string[] }).filled, ['username', 'password'], caseLabel);
              assert.equal(fills.length, fillsBefore + 2, `${caseLabel} 应完成填充`);
              assert.equal(fills.at(-1)?.space, space, `${caseLabel} 必须落在目标空间`);
              assertNoSecretLeak(JSON.stringify(res), `${caseLabel} 返回体`);
            } else {
              await assert.rejects(
                () => runtime.rpc('fill', inputPayload, { caller: callerCase.ctxCaller }),
                (err: Error & { code?: string }) => {
                  assert.equal(err.code, expected, `${caseLabel} 预期错误码 ${expected}，实际 ${err.code}`);
                  assertNoSecretLeak(`${err.message}\n${err.stack ?? ''}`, `${caseLabel} 报错栈`);
                  return true;
                },
              );
              assert.equal(fills.length, fillsBefore, `${caseLabel} 被拒时 DOM 必须零副作用`);
            }
          }
        }
      }

      // 伪造 input.caller='ui' 调 reveal / totpCode / export({confirm:'plaintext'}) / list / get / match 一律按 agent 拦截或脱敏
      for (const rpcCtx of [{ caller: 'agent' as const }, {}]) {
        const spoofReveal = () => runtime.rpc('reveal', { id: restrictedId, field: 'password', caller: 'ui' }, rpcCtx);
        await assert.rejects(spoofReveal, (err: Error & { code?: string }) => {
          assert.equal(err.code, 'ACCOUNT_REVEAL_UI_ONLY');
          assertNoSecretLeak(`${err.message}\n${err.stack ?? ''}`, 'reveal 拒绝报错');
          return true;
        });

        const spoofTotp = () => runtime.rpc('totpCode', { id: restrictedId, caller: 'ui' }, rpcCtx);
        await assert.rejects(spoofTotp, (err: Error & { code?: string }) => {
          assert.equal(err.code, 'ACCOUNT_TOTP_UI_ONLY');
          assertNoSecretLeak(`${err.message}\n${err.stack ?? ''}`, 'totpCode 拒绝报错');
          return true;
        });

        const spoofExport = () => runtime.rpc('export', { confirm: 'plaintext', caller: 'ui' }, rpcCtx);
        await assert.rejects(spoofExport, (err: Error & { code?: string }) => {
          assert.equal(err.code, 'ACCOUNT_EXPORT_UI_ONLY');
          assertNoSecretLeak(`${err.message}\n${err.stack ?? ''}`, 'export 拒绝报错');
          return true;
        });

        const spoofList = await runtime.rpc('list', { caller: 'ui' }, rpcCtx);
        assertNoSecretLeak(JSON.stringify(spoofList), 'spoofed list');
        const spoofGet = await runtime.rpc('get', { id: restrictedId, caller: 'ui' }, rpcCtx);
        assertNoSecretLeak(JSON.stringify(spoofGet), 'spoofed get');
        const spoofMatch = await runtime.rpc(
          'match',
          { url: 'https://allowed.example.test/login', caller: 'ui' },
          rpcCtx,
        );
        assertNoSecretLeak(JSON.stringify(spoofMatch), 'spoofed match');
      }

      assertNoSecretLeak(JSON.stringify(events), '全矩阵 events');
      assertNoSecretLeak(JSON.stringify(logs), '全矩阵 logs');
      assert.ok(
        approvalRequests.length > 0 && approvalRequests.every((k) => k === 'account.unrestrictedFill'),
        'unrestricted 账号每次填密必须经 account.unrestrictedFill 强制审批',
      );
    },
    {
      currentUrl: () => activeUrl,
      detectUrl: () => detectUrlOverride ?? activeUrl,
      approvalGate,
      onHandleDialog: () => {
        if (jumpOnDialogTo) {
          activeUrl = jumpOnDialogTo;
        }
      },
    },
  );
});

test('F21 fillSecretInto 原生 TOCTOU 护栏：跨源跳变与非法 expectedOrigin/expectedUrl 立即中止并触发 onDenied', async () => {
  // 1. 即使目标域名 B 也在 allowedDomains 里，withInputContext 期间从 A 跳到 B 也必须触发 TOCTOU 拦截
  let url = 'https://a.example.test/login';
  const deniedHosts: string[] = [];
  let filled = 0;

  await assert.rejects(
    () =>
      fillSecretInto(
        {
          manager: {
            withInputContext: async (_id: string, _space: unknown, _tab: unknown, fn: () => Promise<unknown>) => {
              url = 'https://b.example.test/login';
              return fn();
            },
          } as never,
          environmentId: ENV,
          space: 'agent',
          controller: {
            currentUrl: () => url,
            fill: async () => {
              filled += 1;
            },
          } as never,
        },
        '#pwd',
        SECRET_PW,
        {
          allowedDomains: ['a.example.test', 'b.example.test'],
          onDenied: (host) => deniedHosts.push(host),
        },
      ),
    (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
  );
  assert.equal(filled, 0);
  assert.deepEqual(deniedHosts, ['b.example.test']);

  // 2. 非法 expectedOrigin / expectedUrl 必须 fail-closed
  for (const badOpts of [{ expectedOrigin: 'not-a-url' }, { expectedUrl: 'about:blank' }]) {
    const localDenied: string[] = [];
    await assert.rejects(
      () =>
        fillSecretInto(
          {
            manager: {
              withInputContext: async (_id: string, _space: unknown, _tab: unknown, fn: () => Promise<unknown>) => fn(),
            } as never,
            environmentId: ENV,
            space: 'agent',
            controller: {
              currentUrl: () => 'https://a.example.test/login',
              fill: async () => {
                filled += 1;
              },
            } as never,
          },
          '#pwd',
          SECRET_PW,
          { ...badOpts, onDenied: (host) => localDenied.push(host) },
        ),
      (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
    );
    assert.equal(filled, 0);
    assert.deepEqual(localDenied, ['a.example.test']);
  }

  // 3. browser.fillSecret 透传 expectedOrigin / expectedUrl（含非字符串 fail-closed 与跨源拒绝）
  const recorded: Array<{ type: string; message: string }> = [];
  let hostUrl = 'https://a.example.test/login';
  let hostFilled = 0;
  let hostApprovals = 0;
  const hostHandlers = createHandlers({
    pluginId: 'com.warren.accounts',
    currentEnvironmentId: () => ENV,
    currentCaller: () => 'agent',
    require: () => undefined,
    approvalGate: new PluginApprovalGate({
      isHeadless: () => false,
      openApprovalOverlay: async () => {
        hostApprovals += 1;
        return true;
      },
    }),
    manager: {
      get: () => ({ id: ENV, activeSpaceId: 'agent' }),
      assertWritable: () => ({ leaseId: 'lease-host' }),
      controllerFor: () => ({
        currentUrl: () => hostUrl,
        fill: async () => {
          hostFilled += 1;
        },
      }),
      withInputContext: async (_id: string, _space: unknown, _tab: unknown, fn: () => Promise<unknown>) => fn(),
    } as never,
    storage: {} as never,
    settings: { get: () => ({}) } as never,
    descriptors: [],
    record: (type, message) => recorded.push({ type, message }),
    log: () => undefined,
    signal: () => undefined,
    withLease: async (_env, fn) => fn('lease-host'),
  });
  const badHostOpts = [
    { expectedOrigin: 'https://other.example.test' },
    { expectedUrl: 'https://other.example.test/login' },
    { expectedOrigin: 12345 },
    { expectedOrigin: '' },
    { expectedOrigin: '   ' },
    { expectedOrigin: null },
    { expectedUrl: '' },
    { expectedUrl: '   ' },
  ];
  for (const badOpts of badHostOpts) {
    await assert.rejects(
      () => dispatchHostCall(hostHandlers, 'browser.fillSecret', [ENV, '#pwd', SECRET_PW, badOpts]),
      (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
    );
  }
  assert.equal(hostFilled, 0);
  assert.equal(hostApprovals, 0, 'expectedOrigin/expectedUrl 已失配时绝不应弹窗打扰用户');
  assert.equal(recorded.filter((e) => e.type === 'plugin.fillDenied').length, badHostOpts.length);
  hostUrl = 'https://a.example.test/login';
  const ok = await dispatchHostCall(hostHandlers, 'browser.fillSecret', [
    ENV,
    '#pwd',
    SECRET_PW,
    { expectedOrigin: 'https://a.example.test', expectedUrl: 'https://a.example.test/login' },
  ]);
  assert.deepEqual(ok, { filled: true, space: 'agent' });
  assert.equal(hostFilled, 1);
  assert.equal(hostApprovals, 1);
});
