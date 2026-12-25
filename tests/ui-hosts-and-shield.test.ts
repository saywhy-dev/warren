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
  const wc = Object.assign(new EventEmitter(), {
    id: Math.floor(Math.random() * 10000) + 10,
    isDestroyed: () => destroyed,
    getOSProcessId: () => 4321,
    loadURL: async () => undefined,
    loadFile: async () => undefined,
    send: (ch: string, payload: unknown) => sent.push({ ch, payload }),
    sendInputEvent: () => undefined,
    focus: () => {
      focused = true;
    },
    close: () => {
      destroyed = true;
    },
    reload: () => undefined,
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
    },
    setIgnoreMouseEvents: () => undefined,
    show: () => {
      visible = true;
    },
    showInactive: () => {
      visible = true;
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
    executeJavaScript: async () => undefined,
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
});

void test('InputShield + devtools-splitter: 注入 viewFactory 控制态切换与 HTML 契约', () => {
  const main = createFakeWindow();
  const layers = new WindowLayerManager(main.win);
  const v = createFakeView();
  let tookOver = false;
  const shield = new InputShield({
    layers,
    theme: 'dark',
    viewFactory: () => v.view,
    onTakeover: () => {
      tookOver = true;
    },
  });
  shield.setMode('agent');
  assert.equal(shield.mode, 'agent');
  const prevent = {
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
  };
  v.wc.emit('will-navigate', prevent, 'warren-action://takeover');
  assert.equal(prevent.prevented, true);
  assert.equal(tookOver, true);

  const html = buildDevToolsSplitterHtml();
  assert.match(html, /splitterBridge/);
  assert.match(html, /data-dock="right"/);
});
