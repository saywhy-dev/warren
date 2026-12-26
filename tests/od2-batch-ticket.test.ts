import test from 'node:test';
import assert from 'node:assert/strict';
import { PluginApprovalGate } from '../src/main/plugins/approval-gate.ts';
import { browserCapabilities } from '../src/main/plugins/api/browser.ts';
import { secretFillOptionsOf } from '../src/main/plugins/api/browser-secret-auth.ts';
import type { CapabilityContext } from '../src/main/plugins/api/types.ts';

function createOd2Fixture() {
  const state = {
    envId: 'env-1',
    runId: 'run-1',
    topUrl: 'https://vault.example/login',
    subLoader: 'loader-1',
    subOrigin: 'https://vault.example',
    subFrameId: 'sub-1',
    tabId: 'tab-1',
    documentVersion: 1,
    space: 'agent' as 'agent' | 'person',
    approvals: 0,
    approvalMetas: [] as Array<Record<string, unknown> | undefined>,
    fills: 0,
    recorded: [] as Array<{ type: string; message: string }>,
    dropTab: false,
  };

  const page = {
    sendOn: async (_sid: string | undefined, method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: {
              id: 'main',
              url: state.topUrl,
              securityOrigin: new URL(state.topUrl).origin,
              loaderId: 'top-loader-1',
            },
            childFrames: [
              {
                frame: {
                  id: state.subFrameId,
                  parentId: 'main',
                  url: `${state.subOrigin}/frame`,
                  securityOrigin: state.subOrigin,
                  loaderId: state.subLoader,
                },
              },
            ],
          },
        };
      }
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 10 };
      if (method === 'DOM.pushNodesByBackendIdsToFrontend') return { nodeIds: params?.backendNodeIds ?? [10] };
      if (method === 'DOM.describeNode') {
        return {
          node: {
            frameId: params?.backendNodeId === 200 ? state.subFrameId : 'main',
            backendNodeId: params?.backendNodeId ?? 100,
            attributes: [],
          },
        };
      }
      if (method === 'DOM.getFrameOwner') return { backendNodeId: 10 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } };
      if (method === 'DOM.requestNode') return { nodeId: 10 };
      if (method === 'Runtime.callFunctionOn') return { result: { value: false } };
      return {};
    },
    send: async function (method: string, params?: Record<string, unknown>) {
      return this.sendOn(undefined, method, params);
    },
    childSessions: () => [],
    frameOf: async () => undefined,
    backendIdFor: async (target: { kind?: string; backendNodeId?: number }) =>
      target?.kind === 'backendNode' ? target.backendNodeId : 100,
  };

  const gate = new PluginApprovalGate({
    isHeadless: () => false,
    isWindowVisible: () => true,
    openApprovalOverlay: async (req) => {
      state.approvals += 1;
      state.approvalMetas.push(req.unrestrictedFillMeta as Record<string, unknown> | undefined);
      return true;
    },
  });

  const manager = {
    get: (id: string) => ({
      id,
      status: 'running',
      activeSpaceId: state.space,
      runtime: state.runId ? { runId: state.runId } : {},
      spaces: [
        {
          id: state.space,
          activeTabId: state.dropTab ? undefined : state.tabId,
          tabs: state.dropTab
            ? []
            : [
                {
                  id: state.tabId,
                  url: state.topUrl,
                  sleeping: false,
                  documentVersion: state.documentVersion,
                },
              ],
        },
      ],
    }),
    controllerFor: () => ({
      page,
      currentUrl: () => state.topUrl,
      fill: async () => {
        state.fills += 1;
        return { ok: true };
      },
    }),
    withInputContext: async (_e: string, _s: unknown, _t: unknown, fn: () => Promise<unknown>) => fn(),
  };

  const makeCtx = (opts: { caller?: 'ui' | 'agent'; withGate?: boolean } = {}): CapabilityContext =>
    ({
      caller: () => opts.caller ?? 'agent',
      env: () => state.envId,
      text: (v: unknown) =>
        typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '',
      deps: {
        pluginId: 'com.warren.accounts',
        manager,
        approvalGate: opts.withGate === false ? undefined : gate,
        record: (type: string, message: string) => state.recorded.push({ type, message }),
      },
    }) as unknown as CapabilityContext;

  const fillSecret = browserCapabilities['browser.fillSecret']!.handler;
  return { state, makeCtx, fillSecret };
}

void test('OD-2: 10 元组 + approvedFieldKinds + consumedFieldKinds 精确复用与全失配重审', async () => {
  const { state, makeCtx, fillSecret } = createOd2Fixture();
  const target = { kind: 'backendNode', backendNodeId: 200 };

  // 1. 合法同批 username -> password -> totp 共用 1 次审批；重复消费 password 必重审
  await fillSecret(makeCtx(), state.envId, target, 'u', {
    accountId: '42',
    accountName: 'Prod',
    unrestrictedBatchId: 'batch-valid-001',
    secretFieldKind: 'username',
    fieldKinds: ['username', 'password', 'totp'],
  });
  await fillSecret(makeCtx(), state.envId, target, 'p-[REDACTED]', {
    accountId: '42',
    unrestrictedBatchId: 'batch-valid-001',
    secretFieldKind: 'password',
    fieldKinds: ['username', 'password', 'totp'],
  });
  await fillSecret(makeCtx(), state.envId, target, '123456', {
    accountId: '42',
    unrestrictedBatchId: 'batch-valid-001',
    secretFieldKind: 'totp',
    fieldKinds: ['username', 'password', 'totp'],
  });
  assert.equal(state.approvals, 1);

  await fillSecret(makeCtx(), state.envId, target, 'p-[REDACTED]', {
    accountId: '42',
    unrestrictedBatchId: 'batch-valid-001',
    secretFieldKind: 'password',
    fieldKinds: ['username', 'password', 'totp'],
  });
  assert.equal(state.approvals, 2);

  // 2. 缺省 fieldKinds 仅批准当次 secretFieldKind，严禁跨字段放大
  await fillSecret(makeCtx(), state.envId, target, 'u', {
    accountId: '42',
    unrestrictedBatchId: 'batch-narrow-002',
    secretFieldKind: 'username',
  });
  await fillSecret(makeCtx(), state.envId, target, 'p-[REDACTED]', {
    accountId: '42',
    unrestrictedBatchId: 'batch-narrow-002',
    secretFieldKind: 'password',
  });
  assert.equal(state.approvals, 4);

  // 3. fieldKinds 显式不含 secretFieldKind 时硬拒 PATH_DENIED（防伪造审批卡）
  await assert.rejects(
    async () => {
      await fillSecret(makeCtx(), state.envId, target, 'p-[REDACTED]', {
        accountId: '42',
        unrestrictedBatchId: 'batch-spoof-003',
        secretFieldKind: 'password',
        fieldKinds: ['username'],
      });
    },
    (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
  );

  // 4. 空 runId 严禁写入或复用批票据缓存
  const beforeEmptyRun = state.approvals;
  state.runId = '';
  await fillSecret(makeCtx(), state.envId, target, 'u', {
    accountId: '42',
    unrestrictedBatchId: 'batch-empty-run',
    secretFieldKind: 'username',
    fieldKinds: ['username', 'password'],
  });
  await fillSecret(makeCtx(), state.envId, target, 'p-[REDACTED]', {
    accountId: '42',
    unrestrictedBatchId: 'batch-empty-run',
    secretFieldKind: 'password',
    fieldKinds: ['username', 'password'],
  });
  assert.equal(state.approvals - beforeEmptyRun, 2);

  // 5. 失配 envId / runId / frameLoaderId / documentVersion / accountId / tabId 必须重新审批
  state.runId = 'run-a';
  const baseBatch = 'batch-tuple-004';
  await fillSecret(makeCtx(), state.envId, target, 'u', {
    accountId: '7',
    unrestrictedBatchId: baseBatch,
    secretFieldKind: 'username',
    fieldKinds: ['username', 'password', 'extra:pin'],
  });
  const afterBase = state.approvals;

  state.subLoader = 'loader-rotated';
  await fillSecret(makeCtx(), state.envId, target, 'p-[REDACTED]', {
    accountId: '7',
    unrestrictedBatchId: baseBatch,
    secretFieldKind: 'password',
    fieldKinds: ['username', 'password', 'extra:pin'],
  });
  assert.equal(state.approvals, afterBase + 1);

  state.envId = 'env-2';
  state.runId = 'run-b';
  await fillSecret(makeCtx(), state.envId, target, '9999', {
    accountId: '7',
    unrestrictedBatchId: baseBatch,
    secretFieldKind: 'extra:pin',
    fieldKinds: ['username', 'password', 'extra:pin'],
  });
  assert.equal(state.approvals, afterBase + 2);

  // 6. 缺少审批门实例 / 非法顶层 URL fail-closed
  await assert.rejects(
    async () => {
      await fillSecret(makeCtx({ withGate: false }), state.envId, target, 'p-[REDACTED]', {});
    },
    (err: Error & { code?: string }) => err.code === 'PLUGIN_APPROVAL_REQUIRED_HEADLESS',
  );
  state.topUrl = 'about:blank';
  await assert.rejects(
    async () => {
      await fillSecret(makeCtx(), state.envId, target, 'p-[REDACTED]', {});
    },
    (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
  );
});

void test('OD-2: secretFillOptionsOf 参数边界、非法值拒绝与跨源豁免阻断', () => {
  const recorded: Array<{ type: string; message: string }> = [];
  const rec = (type: string, message: string) => recorded.push({ type, message });

  const defaults = secretFillOptionsOf(null, 'agent', rec);
  assert.equal(defaults.forbidSandboxFrame, true);
  assert.equal(defaults.allowCrossOriginPage, false);

  const parsed = secretFillOptionsOf(
    {
      accountId: 123,
      accountName: 'Demo',
      unrestrictedBatchId: 'batch-ok-1234',
      secretFieldKind: 'extra:security_code',
      fieldKinds: ['username', 'invalid!', 'extra:security_code', 'username'],
      expectedOrigin: '   ',
      expectedUrl: 'https://a.test',
      readOnlyAntiAutofill: true,
      segmentedTargets: ['#a', '#b'],
    },
    'ui',
    rec,
  );
  assert.equal(parsed.accountId, '123');
  assert.equal(parsed.secretFieldKind, 'extra:security_code');
  assert.deepEqual(parsed.fieldKinds, ['username', 'extra:security_code']);
  assert.equal(parsed.expectedOrigin, '__INVALID_EXPECTED_ORIGIN__');
  assert.equal(parsed.expectedUrl, 'https://a.test');

  assert.throws(
    () => secretFillOptionsOf({ allowCrossOriginFrame: true }, 'agent', rec),
    (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
  );
  assert.throws(
    () => secretFillOptionsOf({ expectedFrameId: '' }, 'agent', rec),
    (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
  );
  assert.ok(recorded.length >= 2);
});
