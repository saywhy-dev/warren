import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import type { BrowserWindow, WebContentsView } from 'electron';
import { validatePluginPackage } from '../src/main/plugins/package.ts';
import type { WindowLayerManager } from '../src/main/ui/layer-manager.ts';
import type { OverlayRequest, PluginApprovalOverlayRequest } from '../src/shared/types.ts';

// 无头 node --test 环境下为 electron 静态导入提供最小 stub，仅服务于 OverlayHost 队列行为验证。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: 'warren-test-stub:electron', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'warren-test-stub:electron') {
      return {
        format: 'module',
        source: 'export class WebContentsView {}\nexport default { WebContentsView };',
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { OverlayHost } = await import('../src/main/ui/overlay-host.ts');

function createFakeOverlayHarness(options?: { deferredReady?: boolean; onCreateView?: (index: number) => void }) {
  const sentStates: Array<OverlayRequest | null> = [];
  let visible = false;
  let windowDestroyed = false;
  let viewCount = 0;
  let beforeOpenCalls = 0;
  let resolvedCalls = 0;
  let closedCalls = 0;
  const viewHandles: Array<{
    destroy: () => void;
    emit: (event: string) => void;
    resolveReady: () => void;
  }> = [];

  const createView = () => {
    const idx = ++viewCount;
    options?.onCreateView?.(idx);
    let closed = false;
    const listeners = new Map<string, Array<() => void>>();
    let resolveReady = () => {};
    const readyPromise = options?.deferredReady
      ? new Promise<void>((resolve) => {
          resolveReady = resolve;
        })
      : Promise.resolve();
    const emit = (event: string) => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn();
    };
    const handle = {
      destroy: () => {
        closed = true;
        emit('destroyed');
      },
      emit,
      resolveReady: () => resolveReady(),
    };
    viewHandles.push(handle);
    return {
      setBackgroundColor: () => {},
      webContents: {
        isDestroyed: () => closed,
        close: () => {
          closed = true;
          emit('destroyed');
        },
        on: (event: string, fn: () => void) => {
          const list = listeners.get(event) ?? [];
          list.push(fn);
          listeners.set(event, list);
        },
        loadURL: () => readyPromise,
        loadFile: () => readyPromise,
        send: (channel: string, payload: unknown) => {
          if (channel === 'overlay:state') sentStates.push(payload as OverlayRequest | null);
        },
        invalidate: () => {},
        focus: () => {},
        getOSProcessId: () => 4242 + idx,
      },
    };
  };

  const fakeWindow = {
    isDestroyed: () => windowDestroyed,
    isFocused: () => true,
    getContentSize: () => [1200, 800],
  };

  const fakeLayers = {
    setSlot: () => {},
    setBounds: () => {},
    setVisible: (_slot: string, next: boolean) => {
      visible = next;
    },
    restack: () => {},
  };

  const host = new OverlayHost({
    window: fakeWindow as unknown as BrowserWindow,
    layers: fakeLayers as unknown as WindowLayerManager,
    preloadPath: '/preload.js',
    loadUrl: () => ({ devUrl: 'http://localhost:5173/?surface=overlay' }),
    onBeforeOpen: () => {
      beforeOpenCalls += 1;
    },
    onResolved: () => {
      resolvedCalls += 1;
    },
    onClosed: () => {
      closedCalls += 1;
    },
    viewFactory: () => createView() as unknown as WebContentsView,
  });

  return {
    host,
    sentStates,
    viewHandles,
    isVisible: () => visible,
    destroyWindow: () => {
      windowDestroyed = true;
    },
    getViewCount: () => viewCount,
    getCounts: () => ({ beforeOpenCalls, resolvedCalls, closedCalls }),
  };
}

function makeApproval(nonce: string, pluginId = 'com.test.plugin'): PluginApprovalOverlayRequest {
  return {
    kind: 'pluginApproval',
    approvalNonce: nonce,
    actionKind: 'install',
    pluginId,
    pluginName: '测试插件',
    title: '审批测试插件',
    summary: '测试审批摘要',
    riskWarnings: ['代码执行警告'],
    permissions: [],
    details: [],
  };
}

void test('OverlayHost 非抢占 FIFO 队列：普通弹窗不顶掉在途表单，按顺序出队 (B-05)', async () => {
  const { host, sentStates, isVisible, getCounts } = createFakeOverlayHarness();

  const pForm = host.open<Record<string, string>>({
    kind: 'form',
    title: '用户表单',
    fields: [{ type: 'text', key: 'name', label: '名称' }],
  });
  // 等待首帧呈现
  await new Promise((r) => setImmediate(r));
  assert.equal(host.currentState()?.kind, 'form');
  assert.equal(isVisible(), true);

  // 后台异步弹窗排队，不得冲掉用户正在填的表单
  const pConfirm = host.open<boolean>({
    kind: 'confirm',
    title: '后台确认',
    description: '请确认',
  });
  const pEdit = host.open<null>({
    kind: 'create-env',
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(host.currentState()?.kind, 'form');

  // 完成表单 -> 自动呈现队列第 1 项 confirm，且不提前触发 onClosed
  host.resolve({ name: 'alpha' });
  assert.deepEqual(await pForm, { name: 'alpha' });
  assert.equal(host.currentState()?.kind, 'confirm');
  assert.equal(getCounts().closedCalls, 0);

  // 完成 confirm -> 自动呈现 create-env
  host.resolve(true);
  assert.equal(await pConfirm, true);
  assert.equal(host.currentState()?.kind, 'create-env');
  assert.equal(getCounts().closedCalls, 0);

  // 完成 create-env -> 队列清空，隐藏遮罩并触发回调
  host.resolve(null);
  assert.equal(await pEdit, null);
  assert.equal(host.currentState(), null);
  assert.equal(isVisible(), false);
  assert.equal(getCounts().beforeOpenCalls, 1);
  assert.equal(getCounts().resolvedCalls, 1);
  assert.equal(getCounts().closedCalls, 1);
  assert.equal(sentStates.at(-1), null);
});

void test('OverlayHost: command-bar 仅可抢占非 pluginApproval，严禁抢占审批卡并保持 approvalNonce 校验 (B-05 / PA1)', async () => {
  const { host } = createFakeOverlayHarness();

  // 1. command-bar 抢占普通 form
  const pForm = host.open({
    kind: 'form',
    title: '表单',
    fields: [{ type: 'text', key: 'k', label: 'K' }],
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(host.currentState()?.kind, 'form');

  const pCmd = host.open({ kind: 'command-bar' });
  await new Promise((r) => setImmediate(r));
  assert.equal(await pForm, null);
  assert.equal(host.currentState()?.kind, 'command-bar');
  host.resolve(null);
  await pCmd;

  // 2. pluginApproval 激活期间，command-bar 必须排队而非抢占
  const pApproval = host.open<boolean>(makeApproval('nonce-1'));
  await new Promise((r) => setImmediate(r));
  assert.equal(host.currentState()?.kind, 'pluginApproval');

  const pQueuedCmd = host.open({ kind: 'command-bar' });
  await new Promise((r) => setImmediate(r));
  assert.equal(host.currentState()?.kind, 'pluginApproval');

  // 错误 nonce 拒绝
  assert.equal(host.resolveApproval('wrong-nonce', true), false);
  assert.equal(host.currentState()?.kind, 'pluginApproval');

  // 正确 nonce 放行 -> 自动轮到排队的 command-bar
  assert.equal(host.resolveApproval('nonce-1', true), true);
  assert.equal(await pApproval, true);
  assert.equal(host.currentState()?.kind, 'command-bar');
  host.resolve(null);
  assert.equal(await pQueuedCmd, null);
});

void test('OverlayHost: cancelApproval 可撤回排队审批卡，destroy 清空所有挂起 Promise', async () => {
  const { host } = createFakeOverlayHarness();

  const pForm = host.open({ kind: 'confirm', title: '确认', description: 'desc' });
  await new Promise((r) => setImmediate(r));
  const pQueuedApproval = host.open<boolean>(makeApproval('queued-nonce'));
  const pQueuedEdit = host.open({ kind: 'create-env' });

  // 撤回队列中的审批卡
  assert.equal(host.cancelApproval('queued-nonce'), true);
  assert.equal(await pQueuedApproval, null);
  assert.equal(host.cancelApproval('queued-nonce'), false);

  // destroy 释放当前与全部队列 Promise
  host.destroy();
  assert.equal(await pForm, null);
  assert.equal(await pQueuedEdit, null);
  assert.equal(host.isOpen, false);
});

void test('validatePluginPackage 支持 inspectorTab.requiresRunning 并校验布尔类型 (E-05 / D-20)', () => {
  const base = {
    name: 'test-plugin',
    version: '1.0.0',
    warren: {
      id: 'com.test.offline-tab',
      name: '离线面板测试',
      apiVersion: '4',
      runtime: 'sandbox',
      server: 'server.js',
      permissions: ['ui.mount'],
      contributes: {
        surfaces: [
          {
            kind: 'inspectorTab',
            id: 'offline-tab',
            title: '离线工作台',
            requiresRunning: false,
          },
          {
            kind: 'inspectorTab',
            id: 'default-tab',
            title: '默认工作台',
          },
        ],
      },
    },
  };

  const valid = validatePluginPackage(base);
  assert.equal(valid.ok, true);
  assert.equal(valid.package?.contributes.surfaces[0]?.requiresRunning, false);
  assert.equal(valid.package?.contributes.surfaces[1]?.requiresRunning, undefined);

  const invalid = validatePluginPackage({
    ...base,
    warren: {
      ...base.warren,
      contributes: {
        surfaces: [
          {
            kind: 'inspectorTab',
            id: 'bad-tab',
            title: '非法类型',
            requiresRunning: 'false',
          },
        ],
      },
    },
  });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => e.includes('requiresRunning')));

  // 双官方插件包清单均显式声明 requiresRunning: false
  for (const pkgPath of ['plugins/account-manager/package.json', 'plugins/whistle/package.json']) {
    const pkg = JSON.parse(readFileSync(path.resolve(pkgPath), 'utf8'));
    const check = validatePluginPackage(pkg);
    assert.equal(check.ok, true, `${pkgPath} 校验失败: ${check.errors.join('; ')}`);
    const insp = check.package?.contributes.surfaces.find((s) => s.kind === 'inspectorTab');
    assert.ok(insp, `${pkgPath} 缺少 inspectorTab`);
    assert.equal(insp.requiresRunning, false, `${pkgPath} 的 inspectorTab 必须显式声明 requiresRunning: false`);
  }
});

void test('OverlayHost (#opening): command-bar 不可抢占正在加载的 pluginApproval (P1-B)', async () => {
  const { host, viewHandles, sentStates } = createFakeOverlayHarness({ deferredReady: true });

  const pApproval = host.open<boolean>(makeApproval('open-nonce'));
  // #ready 尚未完成，此时 command-bar 必须入队而非抢占审批卡
  const pCmd = host.open({ kind: 'command-bar' });
  assert.equal(sentStates.length, 0);

  viewHandles[0]!.resolveReady();
  await new Promise((r) => setImmediate(r));
  assert.equal(host.currentState()?.kind, 'pluginApproval');

  assert.equal(host.resolveApproval('open-nonce', true), true);
  assert.equal(await pApproval, true);
  assert.equal(host.currentState()?.kind, 'command-bar');
  host.resolve(null);
  assert.equal(await pCmd, null);
});

void test('OverlayHost (#opening): cancelApproval 撤回未 ready 审批卡，不弹僵尸卡且后续排队出队 (P1-B)', async () => {
  const { host, viewHandles, sentStates } = createFakeOverlayHarness({ deferredReady: true });

  const pApproval = host.open<boolean>(makeApproval('cancel-opening-nonce'));
  const pQueuedConfirm = host.open<boolean>({ kind: 'confirm', title: '排队确认', description: 'desc' });

  assert.equal(host.cancelApproval('cancel-opening-nonce'), true);
  assert.equal(await pApproval, null);
  assert.equal(host.cancelApproval('cancel-opening-nonce'), false);

  // 让所有已创建视图的 ready Promise 完成
  for (const h of viewHandles) h.resolveReady();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // 不得发送被取消的 pluginApproval 僵尸卡；应直接出队 confirm
  assert.ok(sentStates.every((s) => s?.kind !== 'pluginApproval'));
  assert.equal(host.currentState()?.kind, 'confirm');
  host.resolve(true);
  assert.equal(await pQueuedConfirm, true);
});

void test('OverlayHost (#opening / #finishResolve): 主窗销毁排空 #waitQueue；视图重建须先等 #ready (P1-C)', async () => {
  // 场景 A：#opening 期主窗销毁 -> 当前与排队 Promise 全部 resolve(null) 零悬停
  const h1 = createFakeOverlayHarness({ deferredReady: true });
  const pA1 = h1.host.open<boolean>({ kind: 'confirm', title: 'A1', description: 'd' });
  const pA2 = h1.host.open<boolean>({ kind: 'confirm', title: 'A2', description: 'd' });
  h1.destroyWindow();
  h1.viewHandles[0]!.resolveReady();
  assert.equal(await pA1, null);
  assert.equal(await pA2, null);

  // 场景 B：#finishResolve 时主窗已销毁 -> 排队 Promise 立即排空为 null
  const h2 = createFakeOverlayHarness();
  const pB1 = h2.host.open<boolean>({ kind: 'confirm', title: 'B1', description: 'd' });
  await new Promise((r) => setImmediate(r));
  const pB2 = h2.host.open<boolean>({ kind: 'confirm', title: 'B2', description: 'd' });
  h2.destroyWindow();
  h2.host.resolve(true);
  assert.equal(await pB1, true);
  assert.equal(await pB2, null);

  // 场景 C：队首出队时旧视图已销毁（reclaimIdle/崩溃）但主窗存活 -> 重建视图等待 #ready 后才发 overlay:state
  const h3 = createFakeOverlayHarness({ deferredReady: true });
  const pC1 = h3.host.open<boolean>({ kind: 'confirm', title: 'C1', description: 'd' });
  h3.viewHandles[0]!.resolveReady();
  await new Promise((r) => setImmediate(r));
  const pC2 = h3.host.open<boolean>({ kind: 'confirm', title: 'C2', description: 'd' });
  // 仅销毁旧视图，不销毁主窗；destroyed 事件应触发自愈结算 C1 并重建视图加载 C2
  h3.viewHandles[0]!.destroy();
  assert.equal(await pC1, null);
  assert.equal(h3.getViewCount(), 2);
  // 第二个视图未 ready 前不得发送 C2
  assert.ok(h3.sentStates.every((s) => !(s?.kind === 'confirm' && s.title === 'C2')));
  h3.viewHandles[1]!.resolveReady();
  await new Promise((r) => setImmediate(r));
  assert.equal(h3.host.currentState()?.kind, 'confirm');
  assert.equal((h3.host.currentState() as { title?: string })?.title, 'C2');
  h3.host.resolve(true);
  assert.equal(await pC2, true);
});

void test('OverlayHost: render-process-gone 自动结算在途请求并自愈释放 isOpen (P1-C)', async () => {
  const { host, viewHandles, isVisible } = createFakeOverlayHarness();
  const pForm = host.open({
    kind: 'form',
    title: '表单',
    fields: [{ type: 'text', key: 'x', label: 'X' }],
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(host.isOpen, true);

  viewHandles[0]!.emit('render-process-gone');
  assert.equal(await pForm, null);
  assert.equal(host.isOpen, false);
  assert.equal(isVisible(), false);
});
