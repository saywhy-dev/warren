import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/main/db.ts';
import { createHandlers, dispatchHostCall } from '../src/main/plugins/api/index.ts';
import { PluginApprovalGate } from '../src/main/plugins/approval-gate.ts';
import { currentCaller, runWithPluginContext } from '../src/main/plugins/call-context.ts';
import { SandboxRuntime } from '../src/main/plugins/runtime-sandbox.ts';
import { PluginStorage } from '../src/main/plugins/storage.ts';
import { generatePassword } from '../plugins/account-manager/src/matching.js';
import { doesUrlSatisfyMatchMode } from '../plugins/account-manager/src/uri-match.js';
import { hostAllowed } from '../src/main/browser/policy.ts';

const ROOT = path.join(import.meta.dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'account-manager');
const ENV = 'env-w3a-tier2';
const SECRET_PW = '[REDACTED]-w3a-pw';
const SECRET_TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const PLAIN_USER = 'w3a-user@example.test';

interface W3aHarnessOptions {
  currentUrl?: () => string;
  documentVersion?: () => number;
  detectResult?: () => Record<string, unknown>;
  infoResult?: () => Record<string, unknown>;
  onFillSecret?: (target: unknown, value: string, opts?: Record<string, unknown>) => void;
  onClick?: (target: unknown, opts?: Record<string, unknown>) => void;
}

async function withW3aPlugin(
  run: (ctx: {
    runtime: SandboxRuntime;
    fills: Array<{ target: unknown; value: string; opts?: Record<string, unknown> }>;
    clicks: Array<{ target: unknown; opts?: Record<string, unknown> }>;
    approvals: Array<{ actionKind: string; meta?: Record<string, unknown> }>;
    events: Array<{ type: string; message: string }>;
    logs: string[];
  }) => Promise<void>,
  options: W3aHarnessOptions = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-w3a-tier2-'));
  const storage = new PluginStorage({
    dir,
    pluginId: 'com.warren.accounts',
    db: openDatabase(':memory:'),
  });
  const fills: Array<{ target: unknown; value: string; opts?: Record<string, unknown> }> = [];
  const clicks: Array<{ target: unknown; opts?: Record<string, unknown> }> = [];
  const approvals: Array<{ actionKind: string; meta?: Record<string, unknown> }> = [];
  const events: Array<{ type: string; message: string }> = [];
  const logs: string[] = [];
  let runtime: SandboxRuntime | undefined;

  try {
    await storage.load();
    const currentUrlFn = options.currentUrl ?? (() => 'https://example.test/login');
    const approvalGate = new PluginApprovalGate({
      isHeadless: () => false,
      openApprovalOverlay: async (req) => {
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
        get: () => ({
          id: ENV,
          status: 'running',
          activeSpaceId: 'agent',
          runtime: { runId: 'r1' },
          ...(options.documentVersion
            ? {
                spaces: [
                  {
                    id: 'agent',
                    activeTabId: 't1',
                    tabs: [
                      {
                        id: 't1',
                        shortRef: 't1',
                        url: currentUrlFn(),
                        documentVersion: options.documentVersion(),
                        sleeping: false,
                      },
                    ],
                  },
                ],
              }
            : {}),
        }),
        assertWritable: () => ({ leaseId: 'lease-w3a' }),
        controllerFor: () => ({
          currentUrl: currentUrlFn,
          title: async () => 'W3A Login',
          info: async () =>
            options.infoResult
              ? options.infoResult()
              : {
                  url: currentUrlFn(),
                  title: 'W3A Login',
                  loading: false,
                  dialog: null,
                  tab: { id: 'tab-1', index: 0 },
                  env: ENV,
                },
          detectLoginFields: async () =>
            options.detectResult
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
                },
          handleAutoDialogIfNeeded: async () => undefined,
          assertNoDialog: () => undefined,
          fill: async (target: unknown, value: string, opts?: Record<string, unknown>) => {
            fills.push({ target, value, opts });
            options.onFillSecret?.(target, value, opts);
          },
          click: async (target: unknown, opts?: Record<string, unknown>) => {
            clicks.push({ target, opts });
            options.onClick?.(target, opts);
            return {};
          },
        }),
        withInputContext: async (_id: string, _space: unknown, _tab: unknown, fn: () => Promise<unknown>) => fn(),
      } as never,
      storage,
      settings: { get: () => ({}) } as never,
      descriptors: [],
      record: (type, message) => {
        events.push({ type, message });
      },
      log: (_level, message) => {
        logs.push(message);
      },
      signal: () => undefined,
      withLease: async (_env, fn) => fn('lease-w3a'),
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
      log: () => undefined,
    });
    await runtime.start();
    await run({ runtime, fills, clicks, approvals, events, logs });
  } finally {
    await runtime?.dispose();
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
}

void test('A-07: matchMode 全 6 种模式语义（含 startsWith 防钓鱼前缀、host 禁跨子域、never 零自动推荐）与 equivalentDomains', async () => {
  let pageUrl = 'https://app.example.com/auth/login?next=/home';
  await withW3aPlugin(
    async ({ runtime, fills }) => {
      // 非法 matchMode 被拒绝
      await assert.rejects(
        () =>
          runtime.rpc('create', { name: 'BadMode', url: 'https://example.com', matchMode: 'regex' }, { caller: 'ui' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_MATCH_MODE',
      );

      // 等价域名校验：拒绝裸公共后缀、通配符、少于 2 个不同域名
      await assert.rejects(
        () => runtime.rpc('setEquivalentDomains', { groups: [['github.io', 'vercel.app']] }, { caller: 'ui' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
      );
      await assert.rejects(
        () => runtime.rpc('setEquivalentDomains', { groups: [['*.example.com', 'partner.test']] }, { caller: 'ui' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
      );
      await assert.rejects(
        () => runtime.rpc('setEquivalentDomains', { groups: [['example.com', 'EXAMPLE.COM.']] }, { caller: 'ui' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
      );

      const savedEq = (await runtime.rpc(
        'setEquivalentDomains',
        { groups: [['Example.COM.', 'Partner.TEST', 'example.com']] },
        { caller: 'ui' },
      )) as { equivalentDomains: string[][] };
      assert.deepEqual(savedEq.equivalentDomains, [['example.com', 'partner.test']]);

      const settings = (await runtime.rpc('getMatchSettings', {}, { caller: 'agent' })) as {
        matchModes: string[];
        equivalentDomains: string[][];
      };
      assert.deepEqual(settings.matchModes, ['auto', 'baseDomain', 'host', 'startsWith', 'exact', 'never']);
      assert.deepEqual(settings.equivalentDomains, [['example.com', 'partner.test']]);

      const accBase = (await runtime.rpc(
        'create',
        {
          name: 'BaseDomain',
          url: 'https://login.example.com',
          username: PLAIN_USER,
          password: SECRET_PW,
          matchMode: 'baseDomain',
        },
        { caller: 'ui' },
      )) as { id: number };
      const accHost = (await runtime.rpc(
        'create',
        {
          name: 'HostOnly',
          url: 'https://a.example.com/login',
          username: PLAIN_USER,
          password: SECRET_PW,
          matchMode: 'host',
        },
        { caller: 'ui' },
      )) as { id: number };
      const accPrefix = (await runtime.rpc(
        'create',
        {
          name: 'StartsWith',
          url: 'https://example.com/auth',
          username: PLAIN_USER,
          password: SECRET_PW,
          matchMode: 'startsWith',
        },
        { caller: 'ui' },
      )) as { id: number };
      const accExact = (await runtime.rpc(
        'create',
        {
          name: 'ExactOnly',
          url: 'https://app.example.com/auth/login?next=/home',
          username: PLAIN_USER,
          password: SECRET_PW,
          matchMode: 'exact',
        },
        { caller: 'ui' },
      )) as { id: number };
      const accNever = (await runtime.rpc(
        'create',
        {
          name: 'NeverAuto',
          url: 'https://app.example.com/auth/login?next=/home',
          username: PLAIN_USER,
          password: SECRET_PW,
          matchMode: 'never',
        },
        { caller: 'ui' },
      )) as { id: number };

      // exact 命中（忽略 #hash）且 never 永不命中
      const mExact = (await runtime.rpc(
        'match',
        { url: 'https://app.example.com/auth/login?next=/home#section' },
        { caller: 'agent' },
      )) as { matches: Array<{ account: { id: number; matchMode: string } }> };
      const exactIds = mExact.matches.map((m) => m.account.id);
      assert.ok(exactIds.includes(accExact.id));
      assert.ok(exactIds.includes(accBase.id));
      assert.equal(exactIds.includes(accNever.id), false);
      assert.equal(exactIds.includes(accHost.id), false);
      assert.equal(exactIds.includes(accPrefix.id), false);

      // exact 在 query 不同时拒绝填充
      pageUrl = 'https://app.example.com/auth/login?next=/admin';
      await assert.rejects(
        () => runtime.rpc('fill', { id: accExact.id, environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
      );

      // startsWith 严防钓鱼前缀 https://example.com.evil.com
      const mPhish = (await runtime.rpc(
        'match',
        { url: 'https://example.com.evil.com/auth/steal' },
        { caller: 'agent' },
      )) as {
        matches: Array<{ account: { id: number } }>;
      };
      assert.equal(mPhish.matches.length, 0);
      const mValidPrefix = (await runtime.rpc(
        'match',
        { url: 'https://example.com/auth/oauth?code=1' },
        { caller: 'agent' },
      )) as {
        matches: Array<{ account: { id: number } }>;
      };
      assert.ok(mValidPrefix.matches.some((m) => m.account.id === accPrefix.id));
      pageUrl = 'https://example.com/other';
      await assert.rejects(
        () => runtime.rpc('fill', { id: accPrefix.id, environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
      );

      // host 严禁跨子域匹配与填充
      pageUrl = 'https://b.example.com/login';
      const mHost = (await runtime.rpc('match', { url: pageUrl }, { caller: 'agent' })) as {
        matches: Array<{ account: { id: number } }>;
      };
      assert.equal(
        mHost.matches.some((m) => m.account.id === accHost.id),
        false,
      );
      await assert.rejects(
        () => runtime.rpc('fill', { id: accHost.id, environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
      );

      // equivalentDomains 双向互通匹配 + 宿主 allowedDomains 放行等价域填充
      pageUrl = 'https://sso.partner.test/login';
      const mEq = (await runtime.rpc('match', { url: pageUrl }, { caller: 'agent' })) as {
        matches: Array<{ account: { id: number }; reasons: string[] }>;
      };
      const eqHit = mEq.matches.find((m) => m.account.id === accBase.id);
      assert.ok(eqHit);
      assert.ok(eqHit.reasons.includes('equivalent-domain'));
      const eqFill = (await runtime.rpc('fill', { id: accBase.id, environmentId: ENV }, { caller: 'agent' })) as {
        filled: string[];
      };
      assert.deepEqual(eqFill.filled, ['username', 'password']);
      assert.ok(fills.length >= 2);

      // equivalentDomains 跨 HTTP 协议降级阻断
      pageUrl = 'http://sso.partner.test/login';
      const mEqDown = (await runtime.rpc('match', { url: pageUrl }, { caller: 'agent' })) as {
        matches: Array<{ account: { id: number }; protocolDowngrade?: boolean }>;
      };
      assert.equal(mEqDown.matches.find((m) => m.account.id === accBase.id)?.protocolDowngrade, true);
      await assert.rejects(
        () => runtime.rpc('autoFill', { environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_NO_MATCH',
      );

      // never 账号显式指定 id 可手动 fill（无 id 的 autoFill 绝不选中）
      pageUrl = 'https://app.example.com/auth/login?next=/home';
      const neverOnlyFill = (await runtime.rpc(
        'fill',
        { id: accNever.id, environmentId: ENV },
        { caller: 'agent' },
      )) as {
        filled: string[];
      };
      assert.deepEqual(neverOnlyFill.filled, ['username', 'password']);
    },
    {
      currentUrl: () => pageUrl,
    },
  );
});

void test('A-08 ①: autoLogin 三步登录（username-only → SPA 懒加载 → password-only → 6 格分段 totp-only）通关', async () => {
  let stepPhase = 0; // 0: username, 1: spa loading(none), 2: password, 3: totp, 4: done
  let spaPolls = 0;
  let currentUrl = 'https://sso.example.test/step1';

  await withW3aPlugin(
    async ({ runtime, fills, clicks }) => {
      const created = (await runtime.rpc(
        'create',
        {
          name: 'ThreeStep',
          url: 'https://sso.example.test/step1',
          username: PLAIN_USER,
          password: SECRET_PW,
          totpSecret: SECRET_TOTP,
        },
        { caller: 'ui' },
      )) as { id: number };

      const res = (await runtime.rpc(
        'autoLogin',
        {
          id: created.id,
          environmentId: ENV,
          maxSteps: 4,
          waitMs: 2000,
          pollIntervalMs: 50,
          waitFreshTotp: false,
        },
        { caller: 'agent' },
      )) as {
        ok: boolean;
        completed: boolean;
        pausedReason: string | null;
        stepsExecuted: number;
        history: Array<{ step: string; filled: string[]; submitted: boolean }>;
      };

      assert.equal(res.ok, true);
      assert.equal(res.completed, true);
      assert.equal(res.pausedReason, null);
      assert.equal(res.stepsExecuted, 3);
      assert.deepEqual(
        res.history.map((h) => h.step),
        ['username-only', 'password-only', 'totp-only'],
      );
      assert.equal(clicks.length, 3);
      assert.equal(fills.length, 3);
      assert.ok(spaPolls >= 2, '应等待 SPA 懒加载出现 password-only 字段');
    },
    {
      currentUrl: () => currentUrl,
      documentVersion: () => (stepPhase === 0 ? 1 : stepPhase === 1 || stepPhase === 2 ? 2 : stepPhase === 3 ? 3 : 4),
      onClick: () => {
        if (stepPhase === 0) {
          stepPhase = 1;
          currentUrl = 'https://sso.example.test/step2';
        } else if (stepPhase === 2) {
          stepPhase = 3;
          currentUrl = 'https://sso.example.test/step3';
        } else if (stepPhase === 3) {
          stepPhase = 4;
          currentUrl = 'https://sso.example.test/dashboard';
        }
      },
      detectResult: () => {
        if (stepPhase === 0) {
          return {
            url: currentUrl,
            host: 'sso.example.test',
            step: 'username-only',
            hasCaptcha: false,
            formKind: 'login',
            pageKey: { envId: ENV, runId: 'r1', spaceId: 'agent', tabId: 't1', documentVersion: 1, frameScope: 'main' },
            fields: {
              username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
              submit: { kind: 'submit', selector: '#next', target: '#next', confidence: 0.9 },
            },
          };
        }
        if (stepPhase === 1) {
          spaPolls += 1;
          if (spaPolls >= 2) stepPhase = 2;
          return {
            url: currentUrl,
            host: 'sso.example.test',
            step: 'none',
            hasCaptcha: false,
            pageKey: { envId: ENV, runId: 'r1', spaceId: 'agent', tabId: 't1', documentVersion: 2, frameScope: 'main' },
            fields: {},
          };
        }
        if (stepPhase === 2) {
          return {
            url: currentUrl,
            host: 'sso.example.test',
            step: 'password-only',
            hasCaptcha: false,
            formKind: 'login',
            pageKey: { envId: ENV, runId: 'r1', spaceId: 'agent', tabId: 't1', documentVersion: 2, frameScope: 'main' },
            fields: {
              password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
              submit: { kind: 'submit', selector: '#next', target: '#next', confidence: 0.9 },
            },
          };
        }
        if (stepPhase === 3) {
          return {
            url: currentUrl,
            host: 'sso.example.test',
            step: 'totp-only',
            hasCaptcha: false,
            formKind: 'mfa',
            pageKey: { envId: ENV, runId: 'r1', spaceId: 'agent', tabId: 't1', documentVersion: 3, frameScope: 'main' },
            fields: {
              totp: {
                kind: 'totp',
                selector: '#otp-0',
                target: '#otp-0',
                confidence: 0.95,
                segmentedTargets: ['#otp-0', '#otp-1', '#otp-2', '#otp-3', '#otp-4', '#otp-5'],
              },
              submit: { kind: 'submit', selector: '#verify', target: '#verify', confidence: 0.9 },
            },
          };
        }
        return {
          url: currentUrl,
          host: 'sso.example.test',
          step: 'none',
          hasCaptcha: false,
          pageKey: { envId: ENV, runId: 'r1', spaceId: 'agent', tabId: 't1', documentVersion: 4, frameScope: 'main' },
          fields: {},
        };
      },
    },
  );
});

void test('A-08 ②③④⑤: autoLogin captcha 停机、跨源重定向停机、no-transition 防死循环与 OD-2 逐文档双次审批', async () => {
  // ② captcha 停机
  await withW3aPlugin(
    async ({ runtime, clicks }) => {
      const created = (await runtime.rpc(
        'create',
        { name: 'CapSite', url: 'https://cap.example.test/login', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };
      const res = (await runtime.rpc(
        'autoLogin',
        { id: created.id, environmentId: ENV, waitMs: 500, pollIntervalMs: 50 },
        { caller: 'agent' },
      )) as { ok: boolean; completed: boolean; pausedReason: string; hasCaptcha: boolean; captchaKind: string };
      assert.equal(res.completed, false);
      assert.equal(res.pausedReason, 'captcha');
      assert.equal(res.hasCaptcha, true);
      assert.equal(res.captchaKind, 'turnstile');
      assert.equal(clicks.length, 0);
    },
    {
      currentUrl: () => 'https://cap.example.test/login',
      detectResult: () => ({
        url: 'https://cap.example.test/login',
        host: 'cap.example.test',
        step: 'single',
        hasCaptcha: true,
        captchaKind: 'turnstile',
        fields: {},
      }),
    },
  );

  // ③ 中途跨源跳转到非信任域立即停机
  let redirUrl = 'https://safe.example.test/step1';
  let redirDoc = 1;
  await withW3aPlugin(
    async ({ runtime, clicks }) => {
      const created = (await runtime.rpc(
        'create',
        { name: 'RedirSite', url: 'https://safe.example.test/step1', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };
      const res = (await runtime.rpc(
        'autoLogin',
        { id: created.id, environmentId: ENV, waitMs: 600, pollIntervalMs: 50 },
        { caller: 'agent' },
      )) as { completed: boolean; pausedReason: string; currentOrigin: string; stepsExecuted: number };
      assert.equal(res.completed, false);
      assert.equal(res.pausedReason, 'cross-origin-redirect');
      assert.equal(res.currentOrigin, 'https://untrusted-phish.evil.test');
      assert.equal(res.stepsExecuted, 1);
      assert.equal(clicks.length, 1);
    },
    {
      currentUrl: () => redirUrl,
      documentVersion: () => redirDoc,
      onClick: () => {
        redirUrl = 'https://untrusted-phish.evil.test/steal';
        redirDoc = 2;
      },
      detectResult: () => ({
        url: redirUrl,
        host: new URL(redirUrl).hostname,
        step: redirDoc === 1 ? 'username-only' : 'password-only',
        hasCaptcha: false,
        formKind: 'login',
        pageKey: {
          envId: ENV,
          runId: 'r1',
          spaceId: 'agent',
          tabId: 't1',
          documentVersion: redirDoc,
          frameScope: 'main',
        },
        fields:
          redirDoc === 1
            ? {
                username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
                submit: { kind: 'submit', selector: '#s', target: '#s', confidence: 0.9 },
              }
            : {
                password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.9 },
                submit: { kind: 'submit', selector: '#s', target: '#s', confidence: 0.9 },
              },
      }),
    },
  );

  // ④ 密码错误停在原页面不死循环（no-transition）
  await withW3aPlugin(
    async ({ runtime, clicks }) => {
      const created = (await runtime.rpc(
        'create',
        { name: 'StuckSite', url: 'https://stuck.example.test/login', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };
      const res = (await runtime.rpc(
        'autoLogin',
        { id: created.id, environmentId: ENV, maxSteps: 5, waitMs: 500, pollIntervalMs: 50 },
        { caller: 'agent' },
      )) as { completed: boolean; pausedReason: string; stepsExecuted: number };
      assert.equal(res.completed, false);
      assert.equal(res.pausedReason, 'no-transition');
      assert.equal(res.stepsExecuted, 1);
      assert.equal(clicks.length, 1);
    },
    {
      currentUrl: () => 'https://stuck.example.test/login',
      documentVersion: () => 1,
      detectResult: () => ({
        url: 'https://stuck.example.test/login',
        host: 'stuck.example.test',
        step: 'single',
        hasCaptcha: false,
        formKind: 'login',
        pageKey: { envId: ENV, runId: 'r1', spaceId: 'agent', tabId: 't1', documentVersion: 1, frameScope: 'main' },
        fields: {
          username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
          password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.9 },
          submit: { kind: 'submit', selector: '#s', target: '#s', confidence: 0.9 },
        },
      }),
    },
  );

  // ⑤ OD-2 铁律：unrestricted 账号跨文档两步登录必须触发 2 次独立 OverlayHost 审批（绝不跨 documentVersion 复用票据）
  let od2Step = 1;
  let od2Url = 'https://any.example.test/step1';
  await withW3aPlugin(
    async ({ runtime, approvals, fills }) => {
      const created = (await runtime.rpc(
        'create',
        { name: 'UnrestrictedTwoStep', url: '', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };
      const res = (await runtime.rpc(
        'autoLogin',
        { id: created.id, environmentId: ENV, maxSteps: 3, waitMs: 600, pollIntervalMs: 50 },
        { caller: 'agent' },
      )) as { completed: boolean; stepsExecuted: number };
      assert.equal(res.completed, true);
      assert.equal(res.stepsExecuted, 2);
      assert.equal(fills.length, 2);
      assert.equal(approvals.length, 2, '跨文档两步登录必须独立触发 2 次 OD-2 审批');
      assert.equal(approvals[0]?.actionKind, 'account.unrestrictedFill');
      assert.equal(approvals[1]?.actionKind, 'account.unrestrictedFill');
    },
    {
      currentUrl: () => od2Url,
      documentVersion: () => od2Step,
      onClick: () => {
        if (od2Step === 1) {
          od2Step = 2;
          od2Url = 'https://any.example.test/step2';
        } else {
          od2Step = 3;
          od2Url = 'https://any.example.test/done';
        }
      },
      detectResult: () => {
        if (od2Step === 1) {
          return {
            url: od2Url,
            host: 'any.example.test',
            step: 'username-only',
            hasCaptcha: false,
            formKind: 'login',
            pageKey: { envId: ENV, runId: 'r1', spaceId: 'agent', tabId: 't1', documentVersion: 1, frameScope: 'main' },
            fields: {
              username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
              submit: { kind: 'submit', selector: '#s', target: '#s', confidence: 0.9 },
            },
          };
        }
        if (od2Step === 2) {
          return {
            url: od2Url,
            host: 'any.example.test',
            step: 'password-only',
            hasCaptcha: false,
            formKind: 'login',
            pageKey: { envId: ENV, runId: 'r1', spaceId: 'agent', tabId: 't1', documentVersion: 2, frameScope: 'main' },
            fields: {
              password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.9 },
              submit: { kind: 'submit', selector: '#s', target: '#s', confidence: 0.9 },
            },
          };
        }
        return {
          url: od2Url,
          host: 'any.example.test',
          step: 'none',
          hasCaptcha: false,
          pageKey: { envId: ENV, runId: 'r1', spaceId: 'agent', tabId: 't1', documentVersion: 3, frameScope: 'main' },
          fields: {},
        };
      },
    },
  );
});

void test('A-10: importAccounts 多密码管理器格式自动识别导入（含 Bitwarden match 映射与 PSL 阻断）与 passphrase 熵值评估', async () => {
  await withW3aPlugin(async ({ runtime }) => {
    // 1. bitwarden-json 自动识别（过滤 type !== 1，映射 uris[].match 0..4，folders -> tags，fields -> extraFields）
    const bwJson = JSON.stringify({
      folders: [{ id: 'f-1', name: 'work' }],
      items: [
        { type: 2, name: 'SecureNoteSkipMe', notes: '[REDACTED]-note' },
        {
          type: 1,
          folderId: 'f-1',
          favorite: true,
          name: 'BW-Exact',
          notes: 'exact login',
          fields: [{ name: 'tenant', value: 'acme' }],
          login: {
            username: 'bw@example.test',
            password: SECRET_PW,
            totp: SECRET_TOTP,
            uris: [
              { uri: 'https://bw.example.test/login', match: 3 },
              { uri: 'https://alt.example.test/signin', match: 0 },
            ],
          },
        },
        {
          type: 1,
          name: 'BW-Host',
          login: {
            username: 'h@example.test',
            password: SECRET_PW,
            uris: [{ uri: 'https://host.example.test', match: 1 }],
          },
        },
        {
          type: 1,
          name: 'BW-Prefix',
          login: {
            username: 'p@example.test',
            password: SECRET_PW,
            uris: [{ uri: 'https://prefix.example.test/app', match: 2 }],
          },
        },
        {
          type: 1,
          name: 'BW-Never',
          login: {
            username: 'n@example.test',
            password: SECRET_PW,
            uris: [{ uri: 'https://never.example.test', match: 4 }],
          },
        },
        {
          type: 1,
          name: 'BW-BadPsl',
          login: {
            username: 'bad@example.test',
            password: SECRET_PW,
            uris: [{ uri: 'https://github.io', match: 0 }],
          },
        },
      ],
    });
    const rBwJson = (await runtime.rpc(
      'importAccounts',
      { format: 'auto', strategy: 'skip', content: bwJson },
      { caller: 'ui' },
    )) as { imported: number; failed: number; errors: Array<{ code?: string }> };
    assert.equal(rBwJson.imported, 4);
    assert.equal(rBwJson.failed, 1);
    assert.equal(rBwJson.errors[0]?.code, 'ACCOUNT_INVALID_DOMAIN');

    const listedBw = (await runtime.rpc('list', {}, { caller: 'ui' })) as {
      accounts: Array<{ name: string; matchMode: string; tags: string; pinned: boolean; extraFieldKeys: string[] }>;
    };
    const byName = new Map(listedBw.accounts.map((a) => [a.name, a]));
    assert.equal(byName.get('BW-Exact')?.matchMode, 'exact');
    assert.equal(byName.get('BW-Exact')?.tags, 'work');
    assert.equal(byName.get('BW-Exact')?.pinned, true);
    assert.deepEqual(byName.get('BW-Exact')?.extraFieldKeys, ['tenant']);
    assert.equal(byName.get('BW-Host')?.matchMode, 'host');
    assert.equal(byName.get('BW-Prefix')?.matchMode, 'startsWith');
    assert.equal(byName.get('BW-Never')?.matchMode, 'never');

    // 2. bitwarden-csv 自动识别
    const bwCsv = [
      'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp',
      `dev,1,login,BWCsv,note,"org: warren",0,https://bwcsv.example.test,u1@example.test,${SECRET_PW},`,
      'dev,0,note,SkipNote,skip,,0,,,,',
    ].join('\n');
    const rBwCsv = (await runtime.rpc('importAccounts', { format: 'auto', content: bwCsv }, { caller: 'ui' })) as {
      imported: number;
      failed: number;
    };
    assert.equal(rBwCsv.imported, 1);
    assert.equal(rBwCsv.failed, 0);

    // 3. 1password-csv 自动识别
    const opCsv = [
      'Title,Url,Username,Password,OTPAuth,Favorite,Archived,Tags,Notes',
      `OPSite,https://op.example.test,u2@example.test,${SECRET_PW},${SECRET_TOTP},false,false,sso,op-note`,
    ].join('\n');
    const rOpCsv = (await runtime.rpc('importAccounts', { format: 'auto', content: opCsv }, { caller: 'ui' })) as {
      imported: number;
      failed: number;
    };
    assert.equal(rOpCsv.imported, 1);
    assert.equal(rOpCsv.failed, 0);

    // 4. keepassxc-csv 自动识别
    const kpCsv = [
      'Group,Title,Username,Password,URL,Notes,TOTP,Icon,Last Modified,Created',
      `Root/Internal,KPSite,u3@example.test,${SECRET_PW},https://kp.example.test,kp-note,,0,2026-01-01,2026-01-01`,
    ].join('\n');
    const rKpCsv = (await runtime.rpc('importAccounts', { format: 'auto', content: kpCsv }, { caller: 'ui' })) as {
      imported: number;
      failed: number;
    };
    assert.equal(rKpCsv.imported, 1);
    assert.equal(rKpCsv.failed, 0);

    const listedAll = (await runtime.rpc('list', {}, { caller: 'ui' })) as {
      accounts: Array<{ name: string; tags: string }>;
    };
    assert.equal(listedAll.accounts.find((a) => a.name === 'KPSite')?.tags, 'Root, Internal');
  });

  // 5. generatePassword: passphrase 与 random 熵值评估
  const phrase = generatePassword({
    mode: 'passphrase',
    words: 5,
    separator: '_',
    capitalize: true,
    includeNumber: true,
  }) as { password: string; mode: string; words: number; entropyBits: number; strength: string };
  assert.equal(phrase.mode, 'passphrase');
  assert.equal(phrase.words, 5);
  assert.equal(phrase.password.split('_').length, 5);
  assert.match(phrase.password, /\d$/);
  assert.ok(phrase.entropyBits > 45);
  assert.ok(['fair', 'strong', 'excellent'].includes(phrase.strength));

  const rand = generatePassword({ mode: 'random', length: 24 }) as {
    password: string;
    mode: string;
    entropyBits: number;
    strength: string;
  };
  assert.equal(rand.mode, 'random');
  assert.equal(rand.password.length, 24);
  assert.ok(rand.entropyBits >= 80);
  assert.equal(rand.strength, 'excellent');

  assert.throws(
    () => generatePassword({ mode: 'invalid-mode' }),
    (err: Error & { code?: string }) => err.code === 'ACCOUNT_FIELD_INVALID',
  );
});

void test('W3-R1 回归：等价域仅限 UI+审计、strictOriginOnly、无 URL fail-closed、matchMode 防放宽、端口/前缀边界与 import 上限', async () => {
  // 宿主 hostAllowed strictOriginOnly 严格阻断子域继承与 HTTP 降级
  assert.equal(
    hostAllowed('https://sub.login.example.com/x', ['login.example.com'], {
      allowedOrigins: ['https://login.example.com'],
      strictOriginOnly: true,
    }),
    false,
  );
  assert.equal(
    hostAllowed('http://login.example.com/x', ['login.example.com'], {
      allowedOrigins: ['https://login.example.com'],
      strictOriginOnly: true,
    }),
    false,
  );
  assert.equal(
    hostAllowed('https://login.example.com/x', ['login.example.com'], {
      allowedOrigins: ['https://login.example.com'],
      strictOriginOnly: true,
    }),
    true,
  );
  assert.equal(
    hostAllowed('https://sub.login.example.com/x', ['login.example.com'], {
      strictOriginOnly: true,
    }),
    false,
  );

  // uri-match: 非本地显式/默认端口校验与 startsWith 路径边界
  assert.equal(
    doesUrlSatisfyMatchMode(
      { url: 'https://login.example.com', urls: [], allowedHosts: [] },
      'https://login.example.com:8443/login',
      'host',
    ),
    false,
  );
  assert.equal(
    doesUrlSatisfyMatchMode(
      { url: 'https://example.com/app', urls: [], allowedHosts: [] },
      'https://example.com/app-evil',
      'startsWith',
    ),
    false,
  );
  assert.equal(
    doesUrlSatisfyMatchMode(
      { url: 'https://example.com/app', urls: [], allowedHosts: [] },
      'https://example.com/app2',
      'startsWith',
    ),
    false,
  );
  assert.equal(
    doesUrlSatisfyMatchMode(
      { url: 'https://example.com/app', urls: [], allowedHosts: [] },
      'https://example.com/app/dashboard?tab=1',
      'startsWith',
    ),
    true,
  );

  let pageUrl = 'https://corp.com/login';
  let omitUrl = false;
  await withW3aPlugin(
    async ({ runtime, events }) => {
      // Agent 禁止修改 setEquivalentDomains 并记审计
      await assert.rejects(
        () => runtime.rpc('setEquivalentDomains', { groups: [['corp.com', 'evil.com']] }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_UI_ONLY',
      );
      assert.ok(events.some((e) => e.type === 'plugin.com.warren.accounts.account.equivalentDomainsDenied'));

      // UI 拒绝本地主机与子域名静默上卷
      await assert.rejects(
        () => runtime.rpc('setEquivalentDomains', { groups: [['localhost', '127.0.0.1']] }, { caller: 'ui' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
      );
      await assert.rejects(
        () => runtime.rpc('setEquivalentDomains', { groups: [['sub.corp.com', 'partner.com']] }, { caller: 'ui' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
      );

      // UI 合法设置记审计
      await runtime.rpc('setEquivalentDomains', { groups: [['corp.com', 'partner.com']] }, { caller: 'ui' });
      assert.ok(events.some((e) => e.type === 'plugin.com.warren.accounts.account.equivalentDomainsUpdated'));

      // 等价域在全 HTTPS 账号下不丢弃 HTTPS 降级保护（http://partner.com 被宿主拒填）
      const corpAcc = (await runtime.rpc(
        'create',
        { name: 'CorpHttps', url: 'https://corp.com/login', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };
      pageUrl = 'http://partner.com/login';
      await assert.rejects(
        () => runtime.rpc('fill', { id: corpAcc.id, environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
      );

      // host 模式：缺失 URL 时 fail-closed 拒填
      const hostAcc = (await runtime.rpc(
        'create',
        {
          name: 'StrictHost',
          url: 'https://login.example.com',
          username: PLAIN_USER,
          password: SECRET_PW,
          matchMode: 'host',
        },
        { caller: 'ui' },
      )) as { id: number };
      pageUrl = 'https://login.example.com';
      omitUrl = true;
      await assert.rejects(
        () => runtime.rpc('fill', { id: hostAcc.id, environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
      );
      omitUrl = false;

      // host 模式：显式端口 :8443 被阻断
      pageUrl = 'https://login.example.com:8443/login';
      await assert.rejects(
        () => runtime.rpc('fill', { id: hostAcc.id, environmentId: ENV }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
      );

      // OD-4：Agent 禁止修改任何 matchMode，UI 修改须正常运行
      await assert.rejects(
        () => runtime.rpc('update', { id: hostAcc.id, matchMode: 'baseDomain' }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_UI_ONLY',
      );
      await assert.rejects(
        () => runtime.rpc('update', { id: hostAcc.id, matchMode: 'exact' }, { caller: 'agent' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_UI_ONLY',
      );
      await runtime.rpc('update', { id: hostAcc.id, matchMode: 'exact' }, { caller: 'ui' });

      // autoLogin 入口立即拦截 Agent 跨源豁免参数
      await assert.rejects(
        () =>
          runtime.rpc(
            'autoLogin',
            { id: hostAcc.id, environmentId: ENV, allowCrossOriginPage: true },
            { caller: 'agent' },
          ),
        (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
      );

      // Bitwarden JSON 导入：过滤 match=4 非主 URI、match=5 收敛 host 并附 warning、超 5000 条硬拒
      const bwRes = (await runtime.rpc(
        'importAccounts',
        {
          format: 'bitwarden-json',
          content: JSON.stringify({
            items: [
              {
                type: 1,
                name: 'BW-Regex',
                login: {
                  username: 'rx@example.test',
                  password: SECRET_PW,
                  uris: [
                    { uri: 'https://rx.example.test/a', match: 5 },
                    { uri: 'https://never-sub.example.test/b', match: 4 },
                  ],
                },
              },
            ],
          }),
        },
        { caller: 'ui' },
      )) as { imported: number; warnings?: Array<{ message: string }> };
      assert.equal(bwRes.imported, 1);
      assert.ok(bwRes.warnings && bwRes.warnings.length === 1);
      const listRes = (await runtime.rpc('list', { query: 'BW-Regex' }, { caller: 'ui' })) as {
        accounts: Array<{ name: string; matchMode: string; urls: string[] }>;
      };
      const rx = listRes.accounts.find((a) => a.name === 'BW-Regex');
      assert.equal(rx?.matchMode, 'host');
      assert.deepEqual(rx?.urls, []);

      const tooMany = Array.from({ length: 5001 }, (_, idx) => ({
        name: `Acc-${idx}`,
        url: 'https://bulk.example.test',
        username: 'u',
        password: SECRET_PW,
      }));
      await assert.rejects(
        () => runtime.rpc('importAccounts', { format: 'json', content: JSON.stringify(tooMany) }, { caller: 'ui' }),
        (err: Error & { code?: string }) => err.code === 'ACCOUNT_IMPORT_TOO_LARGE',
      );
    },
    {
      currentUrl: () => pageUrl,
      detectResult: () => ({
        url: omitUrl ? '' : pageUrl,
        host: omitUrl ? '' : new URL(pageUrl).hostname,
        step: 'single',
        hasCaptcha: false,
        formKind: 'login',
        fields: {
          username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
          password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
        },
      }),
      infoResult: () => ({
        url: omitUrl ? '' : pageUrl,
        title: 'Test',
        loading: false,
        dialog: null,
        tab: { id: 'tab-1', index: 0 },
        env: ENV,
      }),
    },
  );
});

void test('W3-R1 回归：autoLogin 错密整页刷新仅提交 1 次密码停机（password-rejected）、username 刷新停机与 never 子域阻断', async () => {
  // 1) 错密整页刷新（documentVersion 1→2→3）最多提交 1 次密码
  let pwDocVer = 1;
  await withW3aPlugin(
    async ({ runtime, fills, clicks }) => {
      const created = (await runtime.rpc(
        'create',
        { name: 'WrongPwSite', url: 'https://wrongpw.example.test/login', username: PLAIN_USER, password: SECRET_PW },
        { caller: 'ui' },
      )) as { id: number };
      const res = (await runtime.rpc(
        'autoLogin',
        { id: created.id, environmentId: ENV, maxSteps: 3, waitMs: 500, pollIntervalMs: 50 },
        { caller: 'agent' },
      )) as { completed: boolean; pausedReason: string; stepsExecuted: number };
      assert.equal(res.completed, false);
      assert.equal(res.pausedReason, 'password-rejected');
      assert.equal(res.stepsExecuted, 1);
      assert.equal(fills.length, 1);
      assert.equal(clicks.length, 1);
    },
    {
      currentUrl: () => 'https://wrongpw.example.test/login',
      documentVersion: () => pwDocVer,
      onClick: () => {
        pwDocVer += 1;
      },
      detectResult: () => ({
        url: 'https://wrongpw.example.test/login',
        host: 'wrongpw.example.test',
        step: 'password-only',
        hasCaptcha: false,
        formKind: 'login',
        pageKey: {
          envId: ENV,
          runId: 'r1',
          spaceId: 'agent',
          tabId: 't1',
          documentVersion: pwDocVer,
          frameScope: 'main',
        },
        fields: {
          password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
          submit: { kind: 'submit', selector: '#s', target: '#s', confidence: 0.9 },
        },
      }),
    },
  );

  // 2) matchMode=never 第 2 步跳转到子域被拒绝（cross-origin-redirect）
  let neverUrl = 'https://app.example.com/login';
  let neverDoc = 1;
  await withW3aPlugin(
    async ({ runtime, clicks }) => {
      const created = (await runtime.rpc(
        'create',
        {
          name: 'NeverSub',
          url: 'https://app.example.com/login',
          username: PLAIN_USER,
          password: SECRET_PW,
          matchMode: 'never',
        },
        { caller: 'ui' },
      )) as { id: number };
      const res = (await runtime.rpc(
        'autoLogin',
        { id: created.id, environmentId: ENV, maxSteps: 3, waitMs: 500, pollIntervalMs: 50 },
        { caller: 'agent' },
      )) as { completed: boolean; pausedReason: string; stepsExecuted: number };
      assert.equal(res.completed, false);
      assert.equal(res.pausedReason, 'cross-origin-redirect');
      assert.equal(res.stepsExecuted, 1);
      assert.equal(clicks.length, 1);
    },
    {
      currentUrl: () => neverUrl,
      documentVersion: () => neverDoc,
      onClick: () => {
        neverUrl = 'https://sub.app.example.com/step2';
        neverDoc = 2;
      },
      detectResult: () => ({
        url: neverUrl,
        host: new URL(neverUrl).hostname,
        step: neverDoc === 1 ? 'username-only' : 'password-only',
        hasCaptcha: false,
        formKind: 'login',
        pageKey: {
          envId: ENV,
          runId: 'r1',
          spaceId: 'agent',
          tabId: 't1',
          documentVersion: neverDoc,
          frameScope: 'main',
        },
        fields:
          neverDoc === 1
            ? {
                username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
                submit: { kind: 'submit', selector: '#s', target: '#s', confidence: 0.9 },
              }
            : {
                password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
                submit: { kind: 'submit', selector: '#s', target: '#s', confidence: 0.9 },
              },
      }),
    },
  );

  // 3) username-only 提交后整页刷新仍停留在同 origin username-only，第二次见到即以 no-transition 停机
  let userDocVer = 1;
  await withW3aPlugin(
    async ({ runtime, fills, clicks }) => {
      const created = (await runtime.rpc(
        'create',
        {
          name: 'WrongUserSite',
          url: 'https://wronguser.example.test/login',
          username: PLAIN_USER,
          password: SECRET_PW,
        },
        { caller: 'ui' },
      )) as { id: number };
      const res = (await runtime.rpc(
        'autoLogin',
        { id: created.id, environmentId: ENV, maxSteps: 3, waitMs: 500, pollIntervalMs: 50 },
        { caller: 'agent' },
      )) as { completed: boolean; pausedReason: string; stepsExecuted: number };
      assert.equal(res.completed, false);
      assert.equal(res.pausedReason, 'no-transition');
      assert.equal(res.stepsExecuted, 1);
      assert.equal(fills.length, 1);
      assert.equal(clicks.length, 1);
    },
    {
      currentUrl: () => 'https://wronguser.example.test/login',
      documentVersion: () => userDocVer,
      onClick: () => {
        userDocVer += 1;
      },
      detectResult: () => ({
        url: 'https://wronguser.example.test/login',
        host: 'wronguser.example.test',
        step: 'username-only',
        hasCaptcha: false,
        formKind: 'login',
        pageKey: {
          envId: ENV,
          runId: 'r1',
          spaceId: 'agent',
          tabId: 't1',
          documentVersion: userDocVer,
          frameScope: 'main',
        },
        fields: {
          username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
          submit: { kind: 'submit', selector: '#s', target: '#s', confidence: 0.9 },
        },
      }),
    },
  );
});
