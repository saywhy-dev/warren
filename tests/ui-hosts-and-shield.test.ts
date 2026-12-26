import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, WebContentsView } from 'electron';
import { InputShield } from '../src/main/input-shield.ts';
import { buildDevToolsSplitterHtml } from '../src/main/ui/devtools-splitter.ts';
import { WindowLayerManager } from '../src/main/ui/layer-manager.ts';
import { OverlayHost } from '../src/main/ui/overlay-host.ts';
import { PopoverHost } from '../src/main/ui/popover-host.ts';
import { TooltipHost } from '../src/main/ui/tooltip-host.ts';

function createFakeWindow(opts: { bounds?: { x: number; y: number; width: number; height: number } } = {}) {
  const emitter = new EventEmitter();
  let visible = false;
  let destroyed = false;
  let focused = false;
  let bounds = opts.bounds ?? { x: 0, y: 0, width: 1200, height: 800 };
  const sent: Array<{ ch: string; payload: unknown }> = [];
  const inputEvents: Array<{ type: string; x: number; y: number }> = [];
  const setBoundsCalls: Array<{ x: number; y: number; width: number; height: number }> = [];
  let reloadCount = 0;
  let showInactiveCount = 0;
  const wc = Object.assign(new EventEmitter(), {
    id: Math.floor(Math.random() * 10000) + 10,
    isDestroyed: () => destroyed,
    getOSProcessId: () => 4321,
    loadURL: async () => undefined,
    loadFile: async () => undefined,
    send: (ch: string, payload: unknown) => sent.push({ ch, payload }),
    sendInputEvent: (event: { type: string; x: number; y: number }) => {
      inputEvents.push(event);
    },
    focus: () => {
      focused = true;
    },
    close: () => {
      destroyed = true;
    },
    reload: () => {
      reloadCount += 1;
      queueMicrotask(() => {
        if (!destroyed) wc.emit('did-finish-load');
      });
    },
    executeJavaScript: async () => undefined,
  });
  const childViews: unknown[] = [];
  const win = Object.assign(emitter, {
    webContents: wc,
    contentView: {
      children: childViews,
      addChildView: (v: unknown, idx?: number) => {
        const existing = childViews.indexOf(v);
        if (existing >= 0) childViews.splice(existing, 1);
        if (typeof idx === 'number') childViews.splice(idx, 0, v);
        else childViews.push(v);
      },
      removeChildView: (v: unknown) => {
        const existing = childViews.indexOf(v);
        if (existing >= 0) childViews.splice(existing, 1);
      },
    },
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isFocused: () => focused,
    getBounds: () => ({ ...bounds }),
    getContentBounds: () => ({ ...bounds }),
    getContentSize: () => [bounds.width, bounds.height] as [number, number],
    setBounds: (next: typeof bounds) => {
      bounds = { ...next };
      setBoundsCalls.push({ ...next });
    },
    setIgnoreMouseEvents: () => undefined,
    show: () => {
      visible = true;
    },
    showInactive: () => {
      visible = true;
      showInactiveCount += 1;
    },
    hide: () => {
      visible = false;
      emitter.emit('hide');
    },
    focus: () => {
      focused = true;
      emitter.emit('focus');
    },
    destroy: () => {
      destroyed = true;
      visible = false;
    },
  });
  return {
    win: win as unknown as BrowserWindow,
    wc,
    sent,
    inputEvents,
    setBoundsCalls,
    getReloadCount: () => reloadCount,
    getShowInactiveCount: () => showInactiveCount,
    isVisible: () => visible,
    isFocused: () => focused,
    isDestroyed: () => destroyed,
  };
}

function createFakeView() {
  let destroyed = false;
  let visible = false;
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const sent: Array<{ ch: string; payload: unknown }> = [];
  const wc = Object.assign(new EventEmitter(), {
    id: Math.floor(Math.random() * 10000) + 50,
    isDestroyed: () => destroyed,
    getOSProcessId: () => 5678,
    loadURL: async () => undefined,
    loadFile: async () => undefined,
    send: (ch: string, payload: unknown) => sent.push({ ch, payload }),
    focus: () => undefined,
    close: () => {
      destroyed = true;
    },
    invalidate: () => undefined,
    executeJavaScript: async (_code: string) => undefined,
  });
  const view = {
    webContents: wc,
    setBackgroundColor: () => undefined,
    setVisible: (v: boolean) => {
      visible = v;
    },
    setBounds: (b: typeof bounds) => {
      bounds = { ...b };
    },
    getBounds: () => ({ ...bounds }),
  };
  return {
    view: view as unknown as WebContentsView,
    wc,
    sent,
    isVisible: () => visible,
    destroy: () => (destroyed = true),
  };
}

void test('PopoverHost: 打开/更新/close() 焦点归还与 idle 回收', async () => {
  const main = createFakeWindow();
  main.win.show();
  const createdWindows: ReturnType<typeof createFakeWindow>[] = [];
  const dismissed: Array<{ id: string; reason: string }> = [];

  class FakeBrowserWindow {
    constructor() {
      const w = createFakeWindow();
      createdWindows.push(w);
      return w.win;
    }
  }

  const host = new PopoverHost({
    mainWindow: main.win,
    preloadPath: '/tmp/preload.cjs',
    loadUrl: () => ({ devUrl: 'http://127.0.0.1:1/popover' }),
    onAction: () => undefined,
    onDismissed: (p) => dismissed.push(p),
    windowCtor: FakeBrowserWindow as never,
    screen: {
      getCursorScreenPoint: () => ({ x: 50, y: 50 }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) as never,
    },
  });

  await host.open({
    id: 'find-in-page',
    anchorRect: { x: 100, y: 40, width: 200, height: 32 },
    size: { width: 280, height: 48 },
    focusable: true,
    props: { envId: 'env-1', space: 'person' },
  });
  assert.equal(host.currentState()?.id, 'find-in-page');
  assert.ok(createdWindows.length >= 1);

  host.close('find-in-page', 'escape');
  assert.equal(host.currentState(), null);
  assert.equal(dismissed.at(-1)?.reason, 'escape');
  assert.equal(main.isFocused(), true, '关闭可聚焦 Popover 后必须将焦点归还主窗口');

  const reclaimed = host.reclaimIdle(0);
  assert.ok(reclaimed >= 1);
  host.destroy();
});

void test('TooltipHost: 双独立槽隔离、hide() 不影响 targetUrl 与 hideAll() 全清', async () => {
  const main = createFakeWindow();
  let child: ReturnType<typeof createFakeWindow> | undefined;

  class FakeBrowserWindow {
    constructor() {
      child = createFakeWindow();
      return child.win;
    }
  }

  const host = new TooltipHost({
    mainWindow: main.win,
    preloadPath: '/tmp/preload.cjs',
    loadUrl: () => ({ devUrl: 'http://127.0.0.1:1/tooltip' }),
    windowCtor: FakeBrowserWindow as never,
  });

  await host.show({
    label: 'Reload',
    side: 'bottom',
    anchor: { x: 10, y: 10, width: 20, height: 20 },
  });
  await host.setTargetUrl('https://example.test/next', { x: 0, y: 0, width: 1200, height: 800 });
  assert.equal(host.currentState()?.tooltip?.label, 'Reload');
  assert.equal(host.currentState()?.targetUrl?.url, 'https://example.test/next');

  host.hide();
  assert.equal(host.currentState()?.tooltip, null);
  assert.equal(host.currentState()?.targetUrl?.url, 'https://example.test/next', 'hide() 不可误清 targetUrl');

  host.hideAll();
  assert.equal(host.currentState(), null);
  assert.equal(host.reclaimIdle(0), 1);
  assert.equal(child?.isDestroyed(), true);
  host.destroy();
});

void test('OverlayHost: 非抢占 FIFO 排队、#opening 审批防抢占与 render-process-gone 自愈', async () => {
  const main = createFakeWindow();
  const views: ReturnType<typeof createFakeView>[] = [];
  const layers = new WindowLayerManager(main.win);
  const host = new OverlayHost({
    window: main.win,
    layers,
    preloadPath: '/tmp/preload.cjs',
    loadUrl: () => ({ devUrl: 'http://127.0.0.1:1/overlay' }),
    viewFactory: () => {
      const v = createFakeView();
      views.push(v);
      return v.view;
    },
  });

  const p1 = host.open({ kind: 'confirm', title: 'First', description: 'm1' });
  const p2 = host.open({ kind: 'confirm', title: 'Second', description: 'm2' });
  await new Promise((r) => setTimeout(r, 10));

  const firstView = views[0]!;
  // 首条请求仍在显示，第二条应在 FIFO 队列等待而非抢占
  const openMsgs = firstView.sent.filter((m) => m.ch === 'overlay:state');
  assert.equal(openMsgs.length, 1);

  host.resolve(true);
  assert.equal(await p1, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(firstView.sent.filter((m) => m.ch === 'overlay:state').length, 2, 'FIFO 队列必须顺延弹出第二条');

  // 模拟 render-process-gone，等待中 Promise 应安全收敛（非永久挂起）
  firstView.wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  const r2 = await p2;
  assert.equal(r2, null);

  // 自愈：崩溃后再次打开应重建新视图；且通用 resolve() 对 pluginApproval 强制按拒绝处理
  const p3 = host.open({ kind: 'confirm', title: 'Third', description: 'm3' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(views.length, 2, 'render-process-gone 后再次 open 应重建视图');
  host.resolve(false);
  assert.equal(await p3, false);

  const pApproval = host.open({
    kind: 'pluginApproval',
    approvalNonce: 'nonce-1',
    pluginId: 'com.test.p',
    pluginName: 'P',
    action: 'grant',
    summary: 'Approve?',
  } as never);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(host.resolveApproval('wrong-nonce', true), false);
  host.resolve(true); // 通用 resolve() 遇到 pluginApproval 一律拒为 false
  assert.equal(await pApproval, false);

  // 预热就绪后再次打开走同步快路径（无需等待新 load）
  const activeView = views[1]!;
  const beforeFastOpen = activeView.sent.filter((m) => m.ch === 'overlay:state').length;
  const pFast = host.open({ kind: 'create-env' });
  assert.equal(
    activeView.sent.filter((m) => m.ch === 'overlay:state').length,
    beforeFastOpen + 1,
    '预热就绪后 open() 必须同帧直推 overlay:state，免去冷启动等待',
  );
  assert.equal(host.currentState()?.kind, 'create-env');
  host.resolve(null);
  assert.equal(await pFast, null);
  host.destroy();
});

void test('InputShield + devtools-splitter: 注入 viewFactory 完整生命周期、showAction 脱敏与 clearTraces', async () => {
  const main = createFakeWindow();
  const layers = new WindowLayerManager(main.win);
  const v = createFakeView();
  const executed: string[] = [];
  let invalidateCount = 0;
  v.wc.executeJavaScript = async (code: string) => {
    executed.push(code);
    return undefined;
  };
  v.wc.invalidate = () => {
    invalidateCount += 1;
  };

  let tookOver = false;
  let finished = false;
  let openedInspector = false;
  const shield = new InputShield({
    layers,
    theme: 'dark',
    viewFactory: () => v.view,
    onTakeover: () => {
      tookOver = true;
    },
    onFinish: () => {
      finished = true;
    },
    onOpenInspector: () => {
      openedInspector = true;
    },
  });

  // 未就绪/未挂载时 showAction 与 clearTraces 必须安全静默跳过
  shield.showAction({ kind: 'click', x: 10, y: 20, label: 'ignored' });
  shield.clearTraces();
  assert.equal(executed.length, 0);

  v.wc.emit('dom-ready');
  shield.setMode('agent');
  shield.setTheme('light');
  shield.setDockAnchor('top-right-compact');
  shield.setShowControlPill(false);
  shield.setCallerLabel('Codex');
  shield.setSession({
    phase: 'acting',
    startedAt: 1000,
    lastActivityAt: 2000,
    lastAction: 'click #btn-deploy',
    actionCount: 2,
    recentSteps: [{ label: 'click #btn-deploy', at: 2000, tone: 'info' }],
  });
  shield.attach(main.win, { x: 0, y: 0, width: 1000, height: 700 });
  shield.setBounds({ x: 10, y: 10, width: 980, height: 680 });
  shield.raise(main.win);
  assert.equal(shield.attached, true);
  assert.equal(shield.mode, 'agent');
  assert.equal(shield.dockAnchor, 'top-right-compact');
  assert.equal(shield.osProcessId, 5678);

  shield.showAction({
    kind: 'fill',
    x: 200,
    y: 120,
    rect: { x: 160, y: 100, width: 80, height: 40 },
    label: 'fill("密码", "hunter2")',
  });
  shield.clearTraces();
  await new Promise((r) => setTimeout(r, 10));

  const actionCall = executed.find((code) => code.includes('__warrenShieldAction'));
  assert.ok(actionCall, '挂载且就绪后 showAction 应推送 __warrenShieldAction');
  assert.ok(!actionCall.includes('hunter2'), 'showAction 必须脱敏敏感标签文本');
  assert.ok(actionCall.includes('[REDACTED]'));
  assert.ok(
    executed.some((code) => code.includes('__warrenShieldClearTraces')),
    'clearTraces 应推送 __warrenShieldClearTraces',
  );
  assert.ok(invalidateCount > 0);

  for (const [url, flag] of [
    ['warren-action://takeover', () => tookOver],
    ['warren-action://finish', () => finished],
    ['warren-action://open-inspector', () => openedInspector],
  ] as const) {
    const prevent = {
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
    };
    v.wc.emit('will-navigate', prevent, url);
    assert.equal(prevent.prevented, true);
    assert.equal(flag(), true);
  }

  shield.setVisible(false);
  shield.showAction({ kind: 'hover', x: 5, y: 5 });
  shield.detach(main.win);
  assert.equal(shield.attached, false);
  shield.destroy();
  assert.equal(shield.osProcessId, undefined);

  const html = buildDevToolsSplitterHtml();
  assert.match(html, /splitterBridge/);
  assert.match(html, /data-dock="right"/);
});

async function waitUntil(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

void test('PopoverHost: 跨平台模拟 darwin 覆盖 warmup、hover bridge、update、窗口事件与 plugin-popover Realm 重置', async () => {
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

  const main = createFakeWindow({ bounds: { x: 10, y: 20, width: 1200, height: 800 } });
  main.win.show();
  main.win.focus();

  const createdWindows: ReturnType<typeof createFakeWindow>[] = [];
  const actions: unknown[] = [];
  const dismissed: Array<{ id: string; reason: string }> = [];
  const beforeReloadIds: number[] = [];
  let cursor = { x: -5000, y: -5000 };

  class FakeBrowserWindow {
    constructor() {
      const w = createFakeWindow();
      createdWindows.push(w);
      return w.win;
    }
  }

  const host = new PopoverHost({
    mainWindow: main.win,
    preloadPath: '/tmp/preload.cjs',
    loadUrl: () => ({ devUrl: 'http://127.0.0.1:1/popover' }),
    onAction: (event) => actions.push(event),
    onDismissed: (payload) => dismissed.push(payload),
    onBeforeReload: (wcId) => beforeReloadIds.push(wcId),
    windowCtor: FakeBrowserWindow as never,
    screen: {
      getCursorScreenPoint: () => ({ ...cursor }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) as never,
    },
  });

  try {
    // 1. warmup() + processInfos() + isOwnedWebContents() + reclaimIdle(idleMs>0)
    host.warmup();
    assert.equal(createdWindows.length, 2);
    const [nonFocusableWin, focusableWin] = createdWindows as [
      ReturnType<typeof createFakeWindow>,
      ReturnType<typeof createFakeWindow>,
    ];
    assert.equal(host.processInfos().length, 2);
    assert.equal(host.isOwnedWebContents(nonFocusableWin.wc as never), true);
    assert.equal(host.isOwnedWebContents(focusableWin.wc as never), true);
    assert.equal(host.isOwnedWebContents(main.wc as never), false);
    assert.equal(host.reclaimIdle(60_000), 0);

    // 2. focusable: false 打开触发 #startHoverBridge（窗内 mouseMove + 移出 mouseLeave）
    await host.open({
      id: 'address-suggest',
      anchorRect: { x: 120, y: 40, width: 320, height: 32 },
      size: { width: 320, height: 180 },
      focusable: false,
      props: { query: 'wa', entries: [], highlighted: 0, width: 320 },
    });
    assert.equal(nonFocusableWin.getShowInactiveCount(), 1);
    assert.equal(host.reclaimIdle(0), 0, '活跃浮卡不可被 reclaimIdle 回收');

    const popBounds = nonFocusableWin.win.getBounds();
    cursor = { x: popBounds.x + 24, y: popBounds.y + 24 };
    await waitUntil(() => nonFocusableWin.inputEvents.some((e) => e.type === 'mouseMove'));
    cursor = { x: popBounds.x + 40, y: popBounds.y + 36 };
    await waitUntil(() => nonFocusableWin.inputEvents.filter((e) => e.type === 'mouseMove').length >= 2);
    cursor = { x: -5000, y: -5000 };
    await waitUntil(() => nonFocusableWin.inputEvents.some((e) => e.type === 'mouseLeave'));

    // 3. update()（更新 anchorRect/size 与 props）、emitAction()、broadcast()
    const setBoundsBeforeUpdate = nonFocusableWin.setBoundsCalls.length;
    await host.update('address-suggest', {
      anchorRect: { x: 160, y: 50, width: 360, height: 32 },
      size: { width: 360, height: 220 },
      props: { query: 'warren', highlighted: 1 },
    });
    assert.ok(nonFocusableWin.setBoundsCalls.length > setBoundsBeforeUpdate);
    assert.deepEqual(host.currentState(), {
      id: 'address-suggest',
      props: { query: 'warren', entries: [], highlighted: 1, width: 320 },
    });
    // 不匹配 id 的 update 与 close 应安全忽略
    await host.update('find-in-page', { props: { envId: 'ignored', space: 'person' } });
    host.close('find-in-page', 'programmatic');
    assert.equal(host.currentState()?.id, 'address-suggest');

    host.emitAction({ id: 'address-suggest', action: 'pick', payload: 'https://example.test' });
    assert.equal(actions.length, 1);

    host.broadcast('popover:theme', 'dark');
    assert.ok(nonFocusableWin.sent.some((m) => m.ch === 'popover:theme' && m.payload === 'dark'));
    assert.ok(focusableWin.sent.some((m) => m.ch === 'popover:theme' && m.payload === 'dark'));

    // 4. 主窗口 move（重定位）/ resize（关闭）/ hide（关闭）
    const setBoundsBeforeMove = nonFocusableWin.setBoundsCalls.length;
    main.win.setBounds({ x: 80, y: 90, width: 1200, height: 800 });
    main.win.emit('move');
    assert.ok(nonFocusableWin.setBoundsCalls.length > setBoundsBeforeMove);

    main.win.emit('resize');
    assert.equal(host.currentState(), null);
    assert.equal(dismissed.at(-1)?.reason, 'resize');

    await host.open({
      id: 'downloads',
      anchorRect: { x: 800, y: 40, width: 40, height: 32 },
      size: { width: 300, height: 200 },
      focusable: false,
      props: { envId: 'env-1' },
    });
    main.win.emit('hide');
    assert.equal(host.currentState(), null);
    assert.equal(dismissed.at(-1)?.reason, 'host');
    main.win.show();

    // 5. plugin-popover 跨 pluginId 切换触发 onBeforeReload + reload()（did-finish-load 重置 Realm）
    await host.open({
      id: 'plugin-popover',
      anchorRect: { x: 200, y: 40, width: 40, height: 32 },
      size: { width: 320, height: 240 },
      focusable: false,
      props: { pluginId: 'com.test.alpha', surfaceId: 'main', space: 'person', url: 'https://a.test' },
    });
    assert.equal(nonFocusableWin.getReloadCount(), 0);
    assert.equal(beforeReloadIds.length, 0);

    await host.open({
      id: 'plugin-popover',
      anchorRect: { x: 200, y: 40, width: 40, height: 32 },
      size: { width: 320, height: 240 },
      focusable: false,
      props: { pluginId: 'com.test.beta', surfaceId: 'main', space: 'person', url: 'https://b.test' },
    });
    assert.equal(nonFocusableWin.getReloadCount(), 1);
    assert.deepEqual(beforeReloadIds, [nonFocusableWin.wc.id]);
    assert.equal(host.currentState()?.id, 'plugin-popover');

    // 切槽到可聚焦窗应先隐藏非聚焦窗，并在 suppressBlur 窗口过期后响应 blur
    await host.open({
      id: 'find-in-page',
      anchorRect: { x: 100, y: 40, width: 200, height: 32 },
      size: { width: 280, height: 48 },
      focusable: true,
      props: { envId: 'env-1', space: 'person' },
    });
    assert.equal(nonFocusableWin.isVisible(), false);
    assert.equal(focusableWin.isVisible(), true);
    await new Promise((r) => setTimeout(r, 100));
    focusableWin.win.emit('blur');
    assert.equal(host.currentState(), null);
    assert.equal(dismissed.at(-1)?.reason, 'blur');
  } finally {
    host.destroy();
    if (originalPlatformDescriptor) {
      Object.defineProperty(process, 'platform', originalPlatformDescriptor);
    }
  }
});
