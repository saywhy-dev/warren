import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/main/db.ts';
import { createHandlers, dispatchHostCall } from '../src/main/plugins/api/index.ts';
import { PluginApprovalGate } from '../src/main/plugins/approval-gate.ts';
import { runWithPluginContext } from '../src/main/plugins/call-context.ts';
import { dispatchHostRead } from '../src/main/plugins/host-read.ts';
import { SandboxRuntime } from '../src/main/plugins/runtime-sandbox.ts';
import { PluginStorage } from '../src/main/plugins/storage.ts';
import type { SpaceId } from '../src/shared/types.ts';

const PLUGIN_DIR = path.resolve(import.meta.dirname, '..', 'plugins', 'account-manager');

const PAGE_LEVEL_31: Array<{
  method: string;
  argsFor: (opts: Record<string, unknown>) => unknown[];
  needsInputContext?: boolean;
}> = [
  // A 组（8 项）
  { method: 'browser.url', argsFor: (o) => [o] },
  { method: 'browser.title', argsFor: (o) => [o] },
  { method: 'browser.events', argsFor: (o) => [o] },
  { method: 'browser.snapshot', argsFor: (o) => [o] },
  { method: 'browser.screenshot', argsFor: (o) => [o] },
  { method: 'browser.goBack', argsFor: (o) => [o] },
  { method: 'browser.goForward', argsFor: (o) => [o] },
  { method: 'browser.dismissDialog', argsFor: (o) => [o], needsInputContext: true },
  // B 组（2 项）
  { method: 'browser.info', argsFor: (o) => ['env-1', o] },
  { method: 'browser.detectLoginFields', argsFor: (o) => ['env-1', o] },
  // C 组（4 项）
  { method: 'browser.highlight', argsFor: (o) => [undefined, o] },
  { method: 'browser.waitForLoadState', argsFor: (o) => [undefined, o] },
  { method: 'browser.acceptDialog', argsFor: (o) => [undefined, o], needsInputContext: true },
  { method: 'browser.reload', argsFor: (o) => [o] },
  // D 组（17 项）
  { method: 'browser.waitFor', argsFor: (o) => [{ selector: '#ok' }, o] },
  { method: 'browser.waitForSelector', argsFor: (o) => ['#ok', o] },
  { method: 'browser.waitForURL', argsFor: (o) => ['https://example.test/', o] },
  { method: 'browser.waitForTimeout', argsFor: (o) => [1, o] },
  { method: 'browser.waitForEvent', argsFor: (o) => ['popup', o] },
  { method: 'browser.navigate', argsFor: (o) => ['https://example.test/', o] },
  { method: 'browser.click', argsFor: (o) => ['#btn', o], needsInputContext: true },
  { method: 'browser.dblclick', argsFor: (o) => ['#btn', o], needsInputContext: true },
  { method: 'browser.hover', argsFor: (o) => ['#btn', o], needsInputContext: true },
  { method: 'browser.drag', argsFor: (o) => ['#src', '#dst', o], needsInputContext: true },
  { method: 'browser.fill', argsFor: (o) => ['#inp', 'hello', o], needsInputContext: true },
  { method: 'browser.selectOption', argsFor: (o) => ['#sel', 'opt1', o], needsInputContext: true },
  { method: 'browser.focus', argsFor: (o) => ['#inp', o], needsInputContext: true },
  { method: 'browser.press', argsFor: (o) => ['Enter', o], needsInputContext: true },
  { method: 'browser.setInputFiles', argsFor: (o) => ['#file', ['/tmp/a.txt'], o], needsInputContext: true },
  { method: 'browser.openTab', argsFor: (o) => ['https://example.test/new', o] },
  { method: 'browser.fillSecret', argsFor: (o) => ['env-1', '#pw', '[REDACTED]', o] },
];

function makeFakeBrowserEnv(options: {
  personDocVer?: number;
  agentDocVer?: number;
  agentTabSleeping?: boolean;
  activeSpaceId?: SpaceId;
  url?: string;
  onHighlight?: (target: unknown) => void;
  onAcceptDialog?: (prompt: unknown) => void;
  onWaitForLoadState?: (state: unknown) => void;
  onControllerFor?: (space: SpaceId) => void;
  onSnapshot?: () => void;
  onScreenshot?: () => void;
  onInputContext?: (envId: string, space: SpaceId, tab: unknown) => void;
  onLease?: (envId: string) => void;
  onConsole?: (envId: string) => void;
  onNetwork?: (envId: string) => void;
}) {
  const state = {
    personDocVer: options.personDocVer ?? 1,
    agentDocVer: options.agentDocVer ?? 1,
    url: options.url ?? 'https://example.test/login',
    activeSpaceId: options.activeSpaceId ?? ('person' as SpaceId),
    agentTabSleeping: Boolean(options.agentTabSleeping),
  };

  const makeController = () => ({
    currentUrl: () => state.url,
    title: async () => 'Example',
    events: () => [],
    info: async () => ({ url: state.url, title: 'Example', loading: false }),
    detectLoginFields: async () => ({
      url: state.url,
      host: 'example.test',
      step: 'single',
      fields: {
        username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
        password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
        submit: { kind: 'submit', selector: '#go', target: '#go', confidence: 0.9 },
      },
      candidates: [],
    }),
    snapshot: async () => {
      options.onSnapshot?.();
      return [{ role: 'button', name: 'OK' }];
    },
    screenshot: async () => {
      options.onScreenshot?.();
      return { base64: 'ok' };
    },
    highlight: async (target: unknown) => {
      options.onHighlight?.(target);
      return { highlighted: target !== undefined };
    },
    waitFor: async () => undefined,
    waitForSelector: async () => ({ found: true }),
    waitForURL: async () => ({ url: state.url }),
    waitForFunction: async () => true,
    waitForLoadState: async (st: unknown) => {
      options.onWaitForLoadState?.(st);
    },
    waitForTimeout: async () => undefined,
    waitForEvent: async () => ({ kind: 'popup' }),
    navigate: async (url: string) => ({ url }),
    reload: async () => ({ url: state.url }),
    goBack: () => undefined,
    goForward: () => undefined,
    navigationState: () => ({ url: state.url }),
    click: async () => ({ ok: true }),
    dblclick: async () => ({ ok: true }),
    hover: async () => ({ ok: true }),
    drag: async () => ({ ok: true }),
    fill: async () => ({ ok: true }),
    selectOption: async () => ({ ok: true }),
    focus: async () => ({ ok: true }),
    press: async () => ({ ok: true }),
    setInputFiles: async () => ({ ok: true }),
    acceptDialog: async (prompt: unknown) => {
      options.onAcceptDialog?.(prompt);
      return { ok: true, type: 'prompt' };
    },
    dismissDialog: async () => ({ ok: true, type: 'alert' }),
    handleAutoDialogIfNeeded: async () => undefined,
    assertNoDialog: () => undefined,
  });

  const manager = {
    selected: 'env-1',
    get: (id: string) =>
      id !== 'env-1'
        ? undefined
        : {
            id: 'env-1',
            name: 'Env 1',
            status: 'running',
            owner: 'none',
            activeSpaceId: state.activeSpaceId,
            runtime: {
              phase: 'ready',
              runId: 'run-42',
              revision: 1,
              since: '2026-01-01T00:00:00.000Z',
              retryable: false,
            },
            spaces: [
              {
                id: 'person',
                label: '我的空间',
                owner: 'none',
                activeTabId: 'tab-p1',
                tabs: [
                  {
                    id: 'tab-p1',
                    space: 'person',
                    title: 'Person',
                    url: state.url,
                    loading: false,
                    audible: false,
                    muted: false,
                    documentVersion: state.personDocVer,
                    createdAt: '2026-01-01T00:00:00.000Z',
                  },
                ],
              },
              {
                id: 'agent',
                label: 'Agent 空间',
                owner: 'none',
                activeTabId: 'tab-a1',
                tabs: [
                  {
                    id: 'tab-a1',
                    space: 'agent',
                    title: 'Agent',
                    url: state.url,
                    loading: false,
                    audible: false,
                    muted: false,
                    sleeping: state.agentTabSleeping,
                    documentVersion: state.agentDocVer,
                    createdAt: '2026-01-01T00:00:00.000Z',
                  },
                ],
              },
            ],
          },
    controllerFor: (_id: string, _tab?: unknown, space: SpaceId = 'agent') => {
      options.onControllerFor?.(space);
      return makeController();
    },
    withInputContext: async (envId: string, space: SpaceId, tab: unknown, fn: () => Promise<unknown>) => {
      options.onInputContext?.(envId, space, tab);
      return fn();
    },
    withScreenshotContext: async (_id: string, _space: SpaceId, fn: () => Promise<unknown>) => fn(),
    newTab: (_id: string, url: string, _opts: unknown, space: SpaceId) => ({ id: 'tab-new', url, space }),
    consoleEntries: (envId: string) => {
      options.onConsole?.(envId);
      return [{ envId, level: 'info', text: 'ok' }];
    },
    networkEntries: (envId: string) => {
      options.onNetwork?.(envId);
      return [{ envId, url: state.url, status: 200 }];
    },
    assertWritable: () => ({ leaseId: 'lease-1' }),
  };

  return { state, manager };
}

test('PB1: 31 项页面级方法 × 4 组合矩阵 + withInputContext + 2 环境级 + waitForFunction 永拒', async () => {
  assert.equal(PAGE_LEVEL_31.length, 31);

  const scenarios: Array<{
    caller: 'ui' | 'agent';
    space: SpaceId;
    expectForbidden?: boolean;
    expectLease?: boolean;
  }> = [
    { caller: 'ui', space: 'person', expectLease: false },
    { caller: 'ui', space: 'agent', expectLease: true },
    { caller: 'agent', space: 'agent', expectLease: true },
    { caller: 'agent', space: 'person', expectForbidden: true },
  ];

  const writeMethods = new Set([
    'browser.goBack',
    'browser.goForward',
    'browser.dismissDialog',
    'browser.acceptDialog',
    'browser.reload',
    'browser.navigate',
    'browser.click',
    'browser.dblclick',
    'browser.hover',
    'browser.drag',
    'browser.fill',
    'browser.selectOption',
    'browser.focus',
    'browser.press',
    'browser.setInputFiles',
    'browser.openTab',
    'browser.fillSecret',
  ]);

  for (const item of PAGE_LEVEL_31) {
    for (const sc of scenarios) {
      let leaseCount = 0;
      let inputCtxCalls = 0;
      let seenSpace: SpaceId | undefined;
      const { manager } = makeFakeBrowserEnv({
        activeSpaceId: 'person',
        onControllerFor: (space) => {
          seenSpace = space;
        },
        onInputContext: (_id, space) => {
          inputCtxCalls += 1;
          seenSpace = space;
        },
      });
      const handlers = createHandlers({
        pluginId: 'com.test.pb1',
        currentEnvironmentId: () => 'env-1',
        currentCaller: () => sc.caller,
        approvalGate: new PluginApprovalGate({
          isHeadless: () => false,
          openApprovalOverlay: async () => true,
        }),
        require: (perm) => {
          if (perm === 'browser.evaluate') {
            throw Object.assign(new Error('denied'), { code: 'PLUGIN_PERMISSION_DENIED' });
          }
        },
        manager: manager as never,
        storage: {} as never,
        settings: { get: () => ({}) } as never,
        descriptors: [],
        record: () => undefined,
        log: () => undefined,
        signal: () => undefined,
        withLease: async (_envId, fn) => {
          leaseCount += 1;
          return fn('lease-1');
        },
      });

      const opts = { space: sc.space };
      if (sc.expectForbidden) {
        await assert.rejects(
          () => Promise.resolve().then(() => dispatchHostCall(handlers, item.method, item.argsFor(opts))),
          (err: Error & { code?: string }) => err.code === 'SPACE_FORBIDDEN',
          `${item.method} agent+person 必须抛 SPACE_FORBIDDEN`,
        );
        assert.equal(leaseCount, 0);
        continue;
      }

      const res = await dispatchHostCall(handlers, item.method, item.argsFor(opts));
      assert.ok(
        res !== undefined ||
          item.method === 'browser.waitFor' ||
          item.method === 'browser.waitForLoadState' ||
          item.method === 'browser.waitForTimeout',
      );
      if (writeMethods.has(item.method)) {
        assert.equal(leaseCount, sc.expectLease ? 1 : 0, `${item.method} ${sc.caller}+${sc.space} 租约断言失败`);
      } else {
        assert.equal(leaseCount, 0, `${item.method} 纯读不应获取租约`);
      }
      if (item.needsInputContext) {
        assert.equal(inputCtxCalls, 1, `${item.method} 必须包裹 withInputContext`);
      }
      if (item.method !== 'browser.openTab') {
        assert.equal(seenSpace, sc.space, `${item.method} 路由 Space 不匹配`);
      }
      if (
        item.method === 'browser.info' ||
        item.method === 'browser.detectLoginFields' ||
        item.method === 'browser.snapshot'
      ) {
        const pageKey = (res as { pageKey?: { runId?: string; spaceId?: SpaceId } }).pageKey;
        assert.equal(pageKey?.runId, 'run-42');
        assert.equal(pageKey?.spaceId, sc.space);
      }
    }
  }

  // 2 项环境级方法 + waitForFunction 永拒
  const seenConsole: string[] = [];
  const seenNetwork: string[] = [];
  const { manager } = makeFakeBrowserEnv({
    onConsole: (id) => seenConsole.push(id),
    onNetwork: (id) => seenNetwork.push(id),
  });
  const handlers = createHandlers({
    pluginId: 'com.test.pb1',
    currentEnvironmentId: () => 'env-1',
    currentCaller: () => 'agent',
    require: (perm) => {
      if (perm === 'browser.evaluate') {
        throw Object.assign(new Error('denied'), { code: 'PLUGIN_PERMISSION_DENIED' });
      }
    },
    manager: manager as never,
    storage: {} as never,
    settings: { get: () => ({}) } as never,
    descriptors: [],
    record: () => undefined,
    log: () => undefined,
    signal: () => undefined,
    withLease: async (_e, fn) => fn('l'),
  });
  await dispatchHostCall(handlers, 'browser.console', [{ environmentId: 'env-other' }]);
  await dispatchHostCall(handlers, 'browser.network', [{ environmentId: 'env-other' }]);
  assert.deepEqual(seenConsole, ['env-other']);
  assert.deepEqual(seenNetwork, ['env-other']);
  await assert.rejects(
    () => dispatchHostCall(handlers, 'browser.waitForFunction', ['() => true']),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_PERMISSION_DENIED',
  );
});

test('PB1: C 组参数消歧 + 休眠标签不唤醒 + snapshot/screenshot 前后双校验 + activeContext', async () => {
  let highlightTarget: unknown = 'unset';
  let acceptPrompt: unknown = 'unset';
  let loadState: unknown = 'unset';
  let controllerCalls = 0;

  const { state, manager } = makeFakeBrowserEnv({
    activeSpaceId: 'person',
    onHighlight: (t) => (highlightTarget = t),
    onAcceptDialog: (p) => (acceptPrompt = p),
    onWaitForLoadState: (s) => (loadState = s),
    onControllerFor: () => (controllerCalls += 1),
    onSnapshot: () => {
      state.personDocVer = 99;
    },
  });

  const handlers = createHandlers({
    pluginId: 'com.test.c',
    currentEnvironmentId: () => 'env-1',
    currentCaller: () => 'ui',
    require: () => undefined,
    manager: manager as never,
    storage: {} as never,
    settings: { get: () => ({}) } as never,
    descriptors: [],
    record: () => undefined,
    log: () => undefined,
    signal: () => undefined,
    withLease: async (_e, fn) => fn('l'),
  });

  await dispatchHostCall(handlers, 'browser.highlight', [undefined, { space: 'person' }]);
  assert.equal(highlightTarget, undefined);

  await dispatchHostCall(handlers, 'browser.acceptDialog', [undefined, { space: 'person' }]);
  assert.equal(acceptPrompt, undefined, 'acceptDialog(undefined, { space }) 绝不可把 opts 填入 prompt');

  await dispatchHostCall(handlers, 'browser.waitForLoadState', [undefined, { space: 'person' }]);
  assert.equal(loadState, 'load', 'waitForLoadState(undefined, { space }) 缺省状态应为 load，绝不可把 opts 当 state');

  // snapshot 执行中发生跨代导航，后置复验抛 TARGET_CHANGED
  await assert.rejects(
    () =>
      dispatchHostCall(handlers, 'browser.snapshot', [
        {
          space: 'person',
          expectedKey: { envId: 'env-1', runId: 'run-42', spaceId: 'person', tabId: 'tab-p1', documentVersion: 1 },
        },
      ]),
    (err: Error & { code?: string }) => err.code === 'TARGET_CHANGED',
  );

  // 休眠标签纯读不调用 controllerFor（零唤醒）
  state.agentTabSleeping = true;
  controllerCalls = 0;
  await assert.rejects(
    () => dispatchHostCall(handlers, 'browser.title', [{ space: 'agent' }]),
    (err: Error & { code?: string }) => err.code === 'TAB_SLEEPING',
  );
  assert.equal(controllerCalls, 0);

  // host-read activeContext 返回权威 pageKey 与 documentVersion
  const active = (await dispatchHostRead(
    { manager: manager as never, require: () => undefined },
    'environment.activeContext',
    undefined,
    [],
  )) as { pageKey?: { runId?: string; tabId?: string; documentVersion?: number }; documentVersion?: number };
  assert.equal(active.pageKey?.runId, 'run-42');
  assert.equal(active.pageKey?.tabId, 'tab-p1');
  assert.equal(active.documentVersion, 99);

  // Fix #9: screenshot({ tabId }) 透传 tabRef、info/detectLoginFields 后置复验、openTab 空空间带 expectedKey 拒 TARGET_CHANGED
  let seenScreenshotTab: unknown;
  const origShotCtx = manager.withScreenshotContext;
  manager.withScreenshotContext = async (_id: string, _space: SpaceId, fn: () => Promise<unknown>, tab?: unknown) => {
    seenScreenshotTab = tab;
    return origShotCtx(_id, _space, fn);
  };
  state.agentTabSleeping = false;
  await dispatchHostCall(handlers, 'browser.screenshot', [{ space: 'person', tabId: 'tab-p1' }]);
  assert.equal(seenScreenshotTab, 'tab-p1');

  const mutateDuringRead = makeFakeBrowserEnv({ activeSpaceId: 'person', personDocVer: 1 });
  const origCtrlFor = mutateDuringRead.manager.controllerFor;
  mutateDuringRead.manager.controllerFor = ((id: string, tab?: unknown, space?: SpaceId) => {
    const c = origCtrlFor(id, tab, space);
    return {
      ...c,
      info: async () => {
        mutateDuringRead.state.personDocVer = 7;
        return { url: 'https://example.test/changed', title: 'Changed', loading: false };
      },
      detectLoginFields: async () => {
        mutateDuringRead.state.personDocVer = 8;
        return {
          url: 'https://example.test/changed',
          host: 'example.test',
          step: 'single',
          fields: {},
          candidates: [],
        };
      },
    };
  }) as typeof mutateDuringRead.manager.controllerFor;
  const mutateHandlers = createHandlers({
    pluginId: 'com.test.fix9',
    currentEnvironmentId: () => 'env-1',
    currentCaller: () => 'ui',
    require: () => undefined,
    manager: mutateDuringRead.manager as never,
    storage: {} as never,
    settings: { get: () => ({}) } as never,
    descriptors: [],
    record: () => undefined,
    log: () => undefined,
    signal: () => undefined,
    withLease: async (_e, fn) => fn('l'),
  });
  await assert.rejects(
    () =>
      dispatchHostCall(mutateHandlers, 'browser.info', [
        'env-1',
        {
          space: 'person',
          expectedKey: { envId: 'env-1', runId: 'run-42', spaceId: 'person', tabId: 'tab-p1', documentVersion: 1 },
        },
      ]),
    (err: Error & { code?: string }) => err.code === 'TARGET_CHANGED',
  );
  await assert.rejects(
    () =>
      dispatchHostCall(mutateHandlers, 'browser.detectLoginFields', [
        'env-1',
        {
          space: 'person',
          expectedKey: { envId: 'env-1', runId: 'run-42', spaceId: 'person', tabId: 'tab-p1', documentVersion: 7 },
        },
      ]),
    (err: Error & { code?: string }) => err.code === 'TARGET_CHANGED',
  );

  // openTab 空空间带陈旧 expectedKey 必须抛 TARGET_CHANGED
  const emptySpace = makeFakeBrowserEnv({ activeSpaceId: 'person' });
  const origGet = emptySpace.manager.get;
  emptySpace.manager.get = ((id: string) => {
    const env = origGet(id);
    if (!env) return undefined;
    return {
      ...env,
      spaces: env.spaces.map((s) => (s.id === 'agent' ? { ...s, activeTabId: undefined, tabs: [] } : s)),
    };
  }) as typeof emptySpace.manager.get;
  const emptyHandlers = createHandlers({
    pluginId: 'com.test.fix9',
    currentEnvironmentId: () => 'env-1',
    currentCaller: () => 'agent',
    require: () => undefined,
    manager: emptySpace.manager as never,
    storage: {} as never,
    settings: { get: () => ({}) } as never,
    descriptors: [],
    record: () => undefined,
    log: () => undefined,
    signal: () => undefined,
    withLease: async (_e, fn) => fn('l'),
  });
  await assert.rejects(
    () =>
      dispatchHostCall(emptyHandlers, 'browser.openTab', [
        'https://example.test/new',
        {
          space: 'agent',
          expectedKey: { envId: 'env-1', runId: 'run-42', spaceId: 'agent', tabId: 'tab-gone', documentVersion: 1 },
        },
      ]),
    (err: Error & { code?: string }) => err.code === 'TARGET_CHANGED',
  );
});

test('PB1 + PB5: account-manager 锁定 expectedKey 跨代 TARGET_CHANGED 与惰性剔除已删 envIds', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-pw2-am-'));
  const storage = new PluginStorage({ dir, pluginId: 'com.warren.accounts', db: openDatabase(':memory:') });
  let docVer = 1;
  let fills = 0;
  let clicks = 0;
  let liveEnvs: Array<{ id: string; name: string; status: string }> = [
    { id: 'env-1', name: 'Env 1', status: 'running' },
  ];
  let runtime: SandboxRuntime | undefined;
  try {
    await storage.load();
    const handlers = createHandlers({
      pluginId: 'com.warren.accounts',
      currentEnvironmentId: () => 'env-1',
      currentCaller: () => 'ui',
      require: () => undefined,
      manager: {
        list: () => liveEnvs,
        get: (id: string) =>
          id !== 'env-1'
            ? undefined
            : {
                id: 'env-1',
                name: 'Env 1',
                status: 'running',
                activeSpaceId: 'person',
                runtime: {
                  phase: 'ready',
                  runId: 'run-1',
                  revision: 1,
                  since: '2026-01-01T00:00:00.000Z',
                  retryable: false,
                },
                spaces: [
                  {
                    id: 'person',
                    label: '我的空间',
                    owner: 'none',
                    activeTabId: 'tab-1',
                    tabs: [
                      {
                        id: 'tab-1',
                        space: 'person',
                        title: 'Login',
                        url: 'https://example.test/login',
                        loading: false,
                        audible: false,
                        muted: false,
                        documentVersion: docVer,
                        createdAt: '2026-01-01T00:00:00.000Z',
                      },
                    ],
                  },
                ],
              },
        controllerFor: () => ({
          currentUrl: () => 'https://example.test/login',
          title: async () => 'Login',
          info: async () => ({ url: 'https://example.test/login', title: 'Login', loading: false }),
          detectLoginFields: async () => ({
            url: 'https://example.test/login',
            host: 'example.test',
            step: 'single',
            fields: {
              username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
              password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
              submit: { kind: 'submit', selector: '#go', target: '#go', confidence: 0.9 },
            },
            candidates: [],
          }),
          fill: async () => {
            fills += 1;
          },
          click: async () => {
            clicks += 1;
          },
          handleAutoDialogIfNeeded: async () => undefined,
          assertNoDialog: () => undefined,
        }),
        withInputContext: async (_id: string, _space: SpaceId, _tab: unknown, fn: () => Promise<unknown>) => fn(),
        assertWritable: () => ({ leaseId: 'lease' }),
      } as never,
      storage,
      settings: { get: () => ({}) } as never,
      descriptors: [],
      record: () => undefined,
      log: () => undefined,
      signal: () => undefined,
      withLease: async (_e, fn) => fn('lease'),
    });

    runtime = new SandboxRuntime({
      pluginId: 'com.warren.accounts',
      entryPath: path.join(PLUGIN_DIR, 'server.js'),
      code: await readFile(path.join(PLUGIN_DIR, 'server.js'), 'utf8'),
      onHostCall: (callPath, args, context) =>
        runWithPluginContext(
          {
            pluginId: 'com.warren.accounts',
            environmentId: context.environmentId ?? 'env-1',
            leaseId: context.leaseId,
            caller: context.caller,
          },
          () => dispatchHostCall(handlers, callPath, args),
        ),
      log: () => undefined,
    });
    await runtime.start();

    const created = (await runtime.rpc(
      'create',
      {
        name: 'Site',
        url: 'https://example.test/login',
        username: 'u',
        password: '[REDACTED]',
        envIds: ['env-1', 'env-deleted'],
      },
      { caller: 'ui' },
    )) as { id: number; accounts: Array<{ id: number; envIds: string[] }> };
    // PB5 惰性剔除已删除 envIds
    const listed = (await runtime.rpc('list', {}, { caller: 'ui' })) as {
      accounts: Array<{ id: number; envIds: string[] }>;
    };
    assert.deepEqual(listed.accounts[0]?.envIds, ['env-1']);

    const detected = (await runtime.rpc(
      'detectFields',
      { environmentId: 'env-1', space: 'person' },
      { caller: 'ui' },
    )) as { pageKey?: { documentVersion?: number } };
    assert.equal(detected.pageKey?.documentVersion, 1);

    // 同源跨代导航（documentVersion 1 -> 2）
    docVer = 2;
    await assert.rejects(
      () =>
        runtime!.rpc(
          'fill',
          {
            id: created.id,
            environmentId: 'env-1',
            space: 'person',
            expectedKey: detected.pageKey,
            submit: true,
          },
          { caller: 'ui' },
        ),
      (err: Error & { code?: string }) => err.code === 'TARGET_CHANGED',
    );
    assert.equal(fills, 0, '跨代导航后绝不允许写入任何字段');
    assert.equal(clicks, 0, '跨代导航后绝不允许点击提交');

    // 确保 envIds 持久化保持干净
    liveEnvs = [];
    const fetched = (await runtime.rpc('get', { id: created.id }, { caller: 'ui' })) as {
      account: { envIds: string[] };
    };
    assert.deepEqual(fetched.account.envIds, []);
  } finally {
    await runtime?.dispose();
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
