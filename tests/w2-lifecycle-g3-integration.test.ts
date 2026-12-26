/**
 * W2 G3 硬门全套集成验证：通过 Node 原生 `registerHooks` 提供轻量 Electron 桩，
 * 直接实例化**真实的 `EnvironmentManager`**（含真实 SQLite Store + EnvSessionFactory +
 * EnvViewCoordinator + LeaseCoordinator + EnvLifecycle + TabManager + CapacityLedger +
 * EffectiveSettings + ReclaimPolicy + dispatchRpc + fillSecretInto + MemoryMonitor）。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activeSettingsEnvOverrides, sanitizeAppSettingsPatch } from '../src/main/domain/approval.ts';
import {
  captureStartupEnvSnapshot,
  diffEffectiveSettings,
  resolveEffectiveSettings,
} from '../src/main/domain/effective-settings.ts';
import { reclaimDecision } from '../src/main/domain/reclaim-policy.ts';
import { CapacityBlockedError } from '../src/main/env/capacity-ledger.ts';
import { EnvLifecycle } from '../src/main/env/lifecycle.ts';
import { fillSecretInto } from '../src/main/browser/fill-secret.ts';
import { MemoryMonitor } from '../src/main/memory-monitor.ts';
import { dispatchRpc, RPC_REGISTRY, type DispatchDeps } from '../src/main/rpc/registry.ts';
import { Store } from '../src/main/store.ts';
import type { Tab, TabManager } from '../src/main/tabs.ts';
import type { EnvironmentConfig, TabState } from '../src/shared/types.ts';

// ── 轻量 Electron 桩（仅供测试进程实例化真实 EnvironmentManager） ─────────

const ELECTRON_STUB_KEY = Symbol.for('warren.g3.electronStub');

interface FakeWebContents extends EventEmitter {
  id: number;
  _url: string;
  _destroyed: boolean;
  _loading: boolean;
  _muted: boolean;
  _throttling: boolean;
  _pid: number;
  debugger: {
    isAttached(): boolean;
    attach(): void;
    detach(): void;
    sendCommand(): Promise<Record<string, never>>;
    on(): void;
    off(): void;
  };
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  isDestroyed(): boolean;
  isCurrentlyAudible(): boolean;
  isAudioMuted(): boolean;
  isDevToolsOpened(): boolean;
  isFocused(): boolean;
  getOSProcessId(): number;
  setWindowOpenHandler(): void;
  setAudioMuted(muted: boolean): void;
  setBackgroundThrottling(enabled: boolean): void;
  setZoomFactor(): void;
  getZoomFactor(): number;
  loadURL(url: string): Promise<void>;
  close(): void;
  focus(): void;
  send(): void;
  capturePage(): Promise<{ toPNG(): Buffer; isEmpty(): boolean }>;
}

interface ElectronStubState {
  nextWcId: number;
  nextPid: number;
  proxyDelayMs: number;
  inFlightPrepare: number;
  maxInFlightPrepare: number;
  onPrepareTick?: () => void;
  onAfterProxy?: () => void;
  allWebContents: Map<number, FakeWebContents>;
}

function createFakeWebContents(state: ElectronStubState): FakeWebContents {
  const emitter = new EventEmitter();
  const wc = Object.assign(emitter, {
    id: state.nextWcId++,
    _url: '',
    _destroyed: false,
    _loading: false,
    _muted: false,
    _throttling: true,
    _pid: state.nextPid++,
    debugger: {
      isAttached: () => false,
      attach: () => {},
      detach: () => {},
      sendCommand: async () => ({}),
      on: () => {},
      off: () => {},
    },
    getURL() {
      return this._url;
    },
    getTitle() {
      return this._url || 'tab';
    },
    isLoading() {
      return this._loading;
    },
    isDestroyed() {
      return this._destroyed;
    },
    isCurrentlyAudible: () => false,
    isAudioMuted() {
      return this._muted;
    },
    isDevToolsOpened: () => false,
    isFocused: () => false,
    getOSProcessId() {
      return this._pid;
    },
    setWindowOpenHandler: () => {},
    setAudioMuted(muted: boolean) {
      this._muted = muted;
    },
    setBackgroundThrottling(enabled: boolean) {
      this._throttling = enabled;
    },
    setZoomFactor: () => {},
    getZoomFactor: () => 1,
    async loadURL(url: string) {
      if (this._destroyed) return;
      this._url = url;
      this._loading = false;
      emitter.emit('did-stop-loading');
    },
    close() {
      if (this._destroyed) return;
      this._destroyed = true;
      emitter.emit('destroyed');
    },
    focus: () => {},
    send: () => {},
    capturePage: async () => ({ toPNG: () => Buffer.alloc(0), isEmpty: () => true }),
  }) as FakeWebContents;
  state.allWebContents.set(wc.id, wc);
  return wc;
}

function installElectronHook(state: ElectronStubState) {
  const g = globalThis as Record<symbol, ElectronStubState>;
  g[ELECTRON_STUB_KEY] = state;
  const stubModuleSource = `
    import { EventEmitter } from 'node:events';
    const KEY = Symbol.for('warren.g3.electronStub');
    const getState = () => globalThis[KEY];
    const makeWc = () => {
      const s = getState();
      const emitter = new EventEmitter();
      const wc = Object.assign(emitter, {
        id: s.nextWcId++,
        _url: '',
        _destroyed: false,
        _loading: false,
        _muted: false,
        _throttling: true,
        _pid: s.nextPid++,
        debugger: {
          isAttached: () => false,
          attach: () => {},
          detach: () => {},
          sendCommand: async () => ({}),
          on: () => {},
          off: () => {},
        },
        getURL() { return this._url; },
        getTitle() { return this._url || 'tab'; },
        isLoading() { return this._loading; },
        isDestroyed() { return this._destroyed; },
        isCurrentlyAudible: () => false,
        isAudioMuted() { return this._muted; },
        isDevToolsOpened: () => false,
        isFocused: () => false,
        getOSProcessId() { return this._pid; },
        setWindowOpenHandler: () => {},
        setAudioMuted(muted) { this._muted = muted; },
        setBackgroundThrottling(enabled) { this._throttling = enabled; },
        setZoomFactor: () => {},
        getZoomFactor: () => 1,
        async loadURL(url) {
          if (this._destroyed) return;
          this._url = url;
          this._loading = false;
          this.emit('did-stop-loading');
        },
        close() {
          if (this._destroyed) return;
          this._destroyed = true;
          this.emit('destroyed');
        },
        focus: () => {},
        send: () => {},
        executeJavaScript: async () => undefined,
        capturePage: async () => ({ toPNG: () => Buffer.alloc(0), isEmpty: () => true }),
      });
      s.allWebContents.set(wc.id, wc);
      return wc;
    };
    const makeSession = () => {
      const noop = () => {};
      return {
        getUserAgent: () => 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36',
        setUserAgent: noop,
        setPermissionRequestHandler: noop,
        protocol: { handle: noop },
        async setProxy() {
          const s = getState();
          s.inFlightPrepare += 1;
          if (s.inFlightPrepare > s.maxInFlightPrepare) s.maxInFlightPrepare = s.inFlightPrepare;
          s.onPrepareTick?.();
          try {
            if (s.proxyDelayMs > 0) {
              await new Promise((r) => setTimeout(r, s.proxyDelayMs));
            }
            s.onPrepareTick?.();
          } finally {
            s.inFlightPrepare -= 1;
            s.onAfterProxy?.();
          }
        },
        setCertificateVerifyProc: noop,
        webRequest: {
          onBeforeRequest: noop,
          onBeforeSendHeaders: noop,
          onHeadersReceived: noop,
          onCompleted: noop,
          onErrorOccurred: noop,
          onSendHeaders: noop,
          onResponseStarted: noop,
          onBeforeRedirect: noop,
        },
        on: noop,
        off: noop,
        removeListener: noop,
        clearCache: async () => {},
        clearStorageData: async () => {},
        fetch: async () => ({ ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) }),
        extensions: {
          getAllExtensions: () => [],
          loadExtension: async () => ({ id: 'ext', name: 'ext' }),
          removeExtension: noop,
        },
      };
    };
    export const session = { fromPath: () => makeSession() };
    export class WebContentsView {
      constructor() { this.webContents = makeWc(); }
      setBounds() {}
      setVisible() {}
      setBackgroundColor() {}
      setBorderRadius() {}
    }
    export class BrowserWindow extends EventEmitter {
      constructor() {
        super();
        this.webContents = makeWc();
        this.contentView = { children: [], addChildView() {}, removeChildView() {} };
      }
      isDestroyed() { return false; }
      isVisible() { return false; }
      isFocused() { return false; }
      isMinimized() { return false; }
      getBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
      getContentBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
      loadURL() { return Promise.resolve(); }
      destroy() {}
    }
    export const Menu = { buildFromTemplate: () => ({ popup() {} }) };
    export const net = { fetch: async () => new Response('', { status: 200 }) };
    export const screen = { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) };
    export default { session, WebContentsView, BrowserWindow, Menu, net, screen };
  `;
  const stubUrl = `data:text/javascript;base64,${Buffer.from(stubModuleSource).toString('base64')}`;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') {
        return { url: stubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  return () => {
    hook.deregister();
    delete g[ELECTRON_STUB_KEY];
  };
}

function makeFakeWindow() {
  const dummyState: ElectronStubState = {
    nextWcId: 9000,
    nextPid: 9000,
    proxyDelayMs: 0,
    inFlightPrepare: 0,
    maxInFlightPrepare: 0,
    allWebContents: new Map(),
  };
  const wc = createFakeWebContents(dummyState);
  const children: unknown[] = [];
  return {
    webContents: wc,
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => false,
    isMinimized: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    getContentSize: () => [1280, 800],
    contentView: {
      children,
      addChildView(view: unknown) {
        if (!children.includes(view)) children.push(view);
      },
      removeChildView(view: unknown) {
        const idx = children.indexOf(view);
        if (idx !== -1) children.splice(idx, 1);
      },
    },
    on: () => {},
    off: () => {},
  };
}

function dumpAllSqliteStrings(store: Store): string[] {
  const db = store.database;
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  const out: string[] = [];
  for (const { name } of tables) {
    const quoted = `"${name.replace(/"/g, '""')}"`;
    const rows = db.prepare(`SELECT * FROM ${quoted}`).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      out.push(JSON.stringify(row));
    }
  }
  return out;
}

test('G3 硬门全链路（真实 EnvironmentManager）：WARREN_MAX_RUNNING=2 + reconfigureStats + 并发重叠度 + 脏页 confirmToken + 跨源子帧 + 压力对照 + 金丝雀审计', async () => {
  const stubState: ElectronStubState = {
    nextWcId: 100,
    nextPid: 1000,
    proxyDelayMs: 25,
    inFlightPrepare: 0,
    maxInFlightPrepare: 0,
    allWebContents: new Map(),
  };
  const uninstallHook = installElectronHook(stubState);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-g3-'));
  const store = new Store(dir);

  let managerForCleanup: { shutdown(): void } | undefined;
  try {
    await store.load();
    await import('../src/main/browser/controller.ts');
    const { EnvironmentManager } = await import('../src/main/environments.ts');
    // 让 view-coordinator 顶层的异步预加载 import('../browser/controller.ts') 落定
    await new Promise((r) => setImmediate(r));

    // 存储配置 maxRunning=8，但启动环境覆盖 WARREN_MAX_RUNNING=2
    store.setAppSettings({ maxRunning: 8, idleHibernateMinutes: 10, theme: 'dark', controlPolicy: 'ask' });
    const envVars: NodeJS.ProcessEnv = { WARREN_MAX_RUNNING: '2' };
    const startupSnapshot = captureStartupEnvSnapshot(envVars);
    let monoClock = 10_000;
    let peakRunning = 0;

    const fakeWin = makeFakeWindow();
    let managerRef: InstanceType<typeof EnvironmentManager> | undefined;
    const recordPeak = () => {
      if (!managerRef) return;
      // 按显式运行阶段统计真正占用容量槽位的环境（queued 排队等待者尚未获槽）
      const occupied = managerRef
        .list()
        .filter(
          (e) =>
            e.runtime?.phase === 'starting' ||
            e.runtime?.phase === 'waking' ||
            e.runtime?.phase === 'ready' ||
            e.runtime?.phase === 'hibernating' ||
            e.runtime?.phase === 'stopping',
        ).length;
      if (occupied > peakRunning) peakRunning = occupied;
    };
    const manager = new EnvironmentManager(store, fakeWin as never, () => recordPeak(), {
      startupEnv: startupSnapshot,
      monoNow: () => monoClock,
    });
    managerRef = manager;
    managerForCleanup = manager;
    stubState.onPrepareTick = recordPeak;

    const applySettings = (patch: Record<string, unknown>) => {
      const prevStored = store.appSettings();
      const sanitized = sanitizeAppSettingsPatch(patch);
      const nextStored = Object.keys(sanitized).length > 0 ? store.setAppSettings(sanitized) : prevStored;
      const prevResolved = resolveEffectiveSettings(prevStored, startupSnapshot);
      const nextResolved = resolveEffectiveSettings(nextStored, startupSnapshot);
      const diff = diffEffectiveSettings(prevResolved, nextResolved);
      manager.applySettings(nextStored, {
        respectEnvOverrides: true,
        lruEvictActionExplicit: sanitized.lruEvictAction !== undefined,
      });
      return { prevResolved, nextResolved, diff };
    };

    const dispatchDeps: DispatchDeps = {
      manager,
      store,
      plugins: {} as DispatchDeps['plugins'],
      isPackaged: false,
      quit: () => {},
    };

    const runningIds = () =>
      manager
        .list()
        .filter((e) => e.status === 'running')
        .map((e) => e.id);
    const dormantIds = () =>
      manager
        .list()
        .filter((e) => e.status === 'dormant')
        .map((e) => e.id);

    // 验证 activeSettingsEnvOverrides 同源派生
    const overrides = activeSettingsEnvOverrides(envVars, store.appSettings());
    assert.deepEqual(overrides, [
      { setting: 'maxRunning', envVar: 'WARREN_MAX_RUNNING', rawValue: '2', effectiveValue: 2 },
    ]);
    assert.equal(manager.maxRunning, 2);

    // 准备 4 个后台环境（headed: false）
    for (const id of ['env1', 'env2', 'env3', 'env4']) {
      manager.create({ id, name: id, headed: false, createdBy: 'human' });
    }

    // ① 串行启动 3 个后台环境：稳定 2 running, 1 dormant
    await manager.start('env1');
    monoClock += 1_000;
    await manager.start('env2');
    monoClock += 1_000;
    await manager.start('env3');

    assert.equal(runningIds().length, 2);
    assert.deepEqual(dormantIds(), ['env1']);
    assert.ok(peakRunning <= 2, `串行峰值 ${peakRunning} 必须 <= 2`);

    const env2Runtime = manager.get('env2')?.runtime;
    assert.equal(env2Runtime?.phase, 'ready');
    assert.ok(env2Runtime?.runId && env2Runtime.runId.startsWith('run-'));
    assert.equal(manager.get('env1')?.runtime?.phase, 'dormant');
    assert.equal(manager.get('env1')?.runtime?.runId, null);

    // ② 停止全部后 Promise.all 并发启动 4 个后台环境：验证真实重叠度 >= 2 且峰值与终态均 <= 2
    for (const id of ['env1', 'env2', 'env3', 'env4']) manager.stop(id);
    peakRunning = 0;
    stubState.maxInFlightPrepare = 0;
    await Promise.all(['env1', 'env2', 'env3', 'env4'].map((id) => manager.start(id)));
    assert.ok(stubState.maxInFlightPrepare >= 2, `并发 prepare 真实重叠度 ${stubState.maxInFlightPrepare} 必须 >= 2`);
    assert.ok(peakRunning <= 2, `并发峰值 ${peakRunning} 必须 <= 2`);
    assert.equal(runningIds().length, 2);
    assert.equal(dormantIds().length, 2);

    // ③ 验证真实 EnvironmentManager.reconfigureStats()：
    //    无关主题/更新间隔改动零重配；审批策略改动不重配 lifecycle/capacity/views 且不缩短活跃租约 TTL
    const beforeIrrelevant = manager.reconfigureStats();
    applySettings({ theme: 'light', updateInterval: '6h' });
    assert.deepEqual(manager.reconfigureStats(), beforeIrrelevant);
    assert.equal(manager.maxRunning, 2);

    const activeLease = manager.acquire('env3', 'agent', 'Codex', 'agent');
    const origExpiresAt = activeLease.expiresAt;
    const beforeApproval = manager.reconfigureStats();
    applySettings({ controlPolicy: 'auto' });
    const afterApproval = manager.reconfigureStats();
    assert.equal(afterApproval.lifecycle, beforeApproval.lifecycle);
    assert.equal(afterApproval.capacity, beforeApproval.capacity);
    assert.equal(afterApproval.views, beforeApproval.views);
    assert.equal(manager.get('env3')?.leaseExpiresAt, origExpiresAt, '无关改动不得缩短既有有效租约');
    manager.release('env3', activeLease.leaseId, 'agent');

    // 验证真实接线字段（tabSleepMinutes / lazyRestoreTabs / throttleBackgroundTabs / showControlPill / devtoolsDefaultDock）
    const beforeWired = manager.reconfigureStats();
    applySettings({
      tabSleepMinutes: 5,
      lazyRestoreTabs: false,
      throttleBackgroundTabs: false,
      showControlPill: false,
      devtoolsDefaultDock: 'bottom',
    });
    const afterWired = manager.reconfigureStats();
    assert.equal(afterWired.lifecycle, beforeWired.lifecycle + 1);
    assert.equal(afterWired.capacity, beforeWired.capacity);
    assert.equal(afterWired.views, beforeWired.views + 1);

    // 复跑串行启 3 个与并发启 4 个：依然严格 <= 2 running 且 dormantIds === 2
    for (const id of ['env1', 'env2', 'env3', 'env4']) manager.stop(id);
    peakRunning = 0;
    stubState.maxInFlightPrepare = 0;
    await manager.start('env1');
    monoClock += 1_000;
    await manager.start('env2');
    monoClock += 1_000;
    await manager.start('env3');
    assert.equal(runningIds().length, 2);
    assert.equal(dormantIds().length, 1);
    assert.ok(peakRunning <= 2);

    for (const id of ['env1', 'env2', 'env3', 'env4']) manager.stop(id);
    peakRunning = 0;
    stubState.maxInFlightPrepare = 0;
    await Promise.all(['env1', 'env2', 'env3', 'env4'].map((id) => manager.start(id)));
    assert.ok(stubState.maxInFlightPrepare >= 2);
    assert.ok(peakRunning <= 2);
    assert.equal(runningIds().length, 2);
    assert.equal(dormantIds().length, 2);

    // ④ 两个运行环境分别标为 pinned 与通过真实 markWebContentsEdited 标为 edited 后启动第 3 个：
    //    确定性抛 CAPACITY_BLOCKED，且受保护环境零销毁！
    const [r1, r2] = runningIds();
    assert.ok(r1 && r2);
    applySettings({ pinnedEnvIds: [r1] });
    const r2Tab = manager.tabsOf(r2, 'person')[0]!;
    const r2Wc = [...stubState.allWebContents.values()].find((wc) => wc.getURL() === r2Tab.url && !wc.isDestroyed())!;
    assert.ok(r2Wc, '应找到真实 WebContents');
    assert.equal(manager.markWebContentsEdited(r2Wc.id), true);
    assert.equal(manager.get(r2)?.editDirtiness, 'edited');

    const thirdId = ['env1', 'env2', 'env3', 'env4'].find((id) => id !== r1 && id !== r2)!;
    manager.stop(thirdId);
    await assert.rejects(
      () => manager.start(thirdId),
      (err: unknown) => err instanceof CapacityBlockedError && err.code === 'CAPACITY_BLOCKED',
    );
    assert.equal(manager.get(r1)?.status, 'running', 'pinned 环境必须存活');
    assert.equal(manager.get(r2)?.status, 'running', 'edited 脏页环境必须存活');
    assert.equal(manager.get(thirdId)?.status, 'stopped');

    // 自动休眠（idle / manual-bulk / memory-pressure）与唤醒同样严格拦截
    monoClock += 20 * 60_000;
    assert.deepEqual(manager.hibernateBackground(), []);
    assert.equal(manager.hibernate(r2, '压力测试', { trigger: 'memory-pressure' }), false);

    // 验证 dispatchRpc 触发 dormant 环境自动唤醒满槽时抛 CAPACITY_BLOCKED 且不穿透 handler
    const dormantCandidate = ['env1', 'env2', 'env3', 'env4'].find((id) => id !== r1 && id !== r2 && id !== thirdId)!;
    assert.equal(manager.isDormant(dormantCandidate), true);
    await assert.rejects(
      () => dispatchRpc(dispatchDeps, 'browser.info', { id: dormantCandidate }),
      (err: Error & { code?: string }) => err.code === 'CAPACITY_BLOCKED',
    );
    for (const noWakeMethod of [
      'env.list',
      'env.get',
      'env.finish',
      'env.release',
      'env.moveToGroup',
      'env.hibernate',
    ]) {
      assert.notEqual(RPC_REGISTRY[noWakeMethod]?.wake, true, `${noWakeMethod} 不得声明 wake: true`);
    }

    // ⑤ 手动休眠脏环境 + confirmToken 编辑代际防误弃：
    const guard1 = manager.hibernateWithGuard(r2, 'manual');
    assert.equal(guard1.ok, false);
    assert.equal(guard1.blockedReason, 'unsaved-edits');
    assert.equal(guard1.dirtyTabCount, 1);
    assert.ok(guard1.confirmToken);

    // 弹窗打开期间再次编辑（零载荷信号再次到达）-> 旧 confirmToken 必须失效并要求重确认！
    assert.equal(manager.markWebContentsEdited(r2Wc.id), true);
    const guard2 = manager.hibernateWithGuard(r2, 'manual', {
      discardUnsaved: true,
      confirmToken: guard1.confirmToken,
    });
    assert.equal(guard2.ok, false);
    assert.equal(guard2.blockedReason, 'unsaved-edits');
    assert.ok(guard2.confirmToken && guard2.confirmToken !== guard1.confirmToken);

    // RPC env.hibernate 不带 discardUnsaved 抛 ENV_HAS_UNSAVED_EDITS
    await assert.rejects(
      () => dispatchRpc(dispatchDeps, 'env.hibernate', { id: r2 }),
      (err: Error & { code?: string; details?: { remedy?: string } }) =>
        err.code === 'ENV_HAS_UNSAVED_EDITS' && Boolean(err.details?.remedy?.includes('--discard-unsaved')),
    );
    assert.equal(manager.get(r2)?.status, 'running');

    // 带最新 confirmToken 放行休眠
    assert.deepEqual(
      manager.hibernateWithGuard(r2, 'manual', { discardUnsaved: true, confirmToken: guard2.confirmToken }),
      { ok: true },
    );
    assert.equal(manager.isDormant(r2), true);

    // ⑥ 跨源子帧 did-frame-navigate 自动标 unknown，保护其不被自动休眠误伤
    manager.stop(r1);
    applySettings({ pinnedEnvIds: [] });
    await manager.start(thirdId);
    const thirdTab = manager.tabsOf(thirdId, 'person')[0]!;
    const thirdWc = [...stubState.allWebContents.values()].find(
      (wc) => wc.getURL() === thirdTab.url && !wc.isDestroyed(),
    )!;
    thirdWc.emit('did-frame-navigate', {}, 'https://cross-origin-widget.test/form', 200, 'OK', false);
    assert.equal(manager.get(thirdId)?.editDirtiness, 'unknown', '跨源子帧必须保守标记为 unknown');
    assert.equal(manager.hibernate(thirdId, '自动测试', { trigger: 'memory-pressure' }), false);

    // ⑦ 金丝雀隐私审计：fillSecretInto 填入含金丝雀密码并标脏，扫描 SQLite 全库确认零明文落盘
    const canary = 'CANARY_SECRET_DRAFT_9f8e7d6c5b';
    manager.wake(r2);
    const fakeController = {
      currentUrl: () => 'https://example.test/login',
      handleAutoDialogIfNeeded: async () => ({ handled: false }),
      assertNoDialog: () => {},
      fill: async () => ({ ok: true }),
    };
    await fillSecretInto(
      {
        manager,
        environmentId: r2,
        space: 'person',
        controller: fakeController as unknown as Parameters<typeof fillSecretInto>[0]['controller'],
      },
      { kind: 'css', selector: '#password' },
      canary,
    );
    assert.equal(manager.get(r2)?.editDirtiness, 'edited', 'fillSecretInto 成功后必须标记标签为 edited');

    const rows = dumpAllSqliteStrings(store);
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.equal(row.includes(canary), false, 'SQLite 全库严禁落盘表单/秘密金丝雀明文');
    }
    for (const event of store.events()) {
      assert.equal(event.message.includes(canary), false, '事件表严禁落盘表单/秘密金丝雀明文');
    }

    // ⑧ MemoryMonitor 压力巡检对照验证：放开上限临时同时运行干净环境 env4 与脏环境 r2，
    //    断言压力扫描真正触发并回收干净对照 env4，同时精准跳过含未保存编辑的 r2！
    manager.stop(thirdId);
    manager.create({ id: 'clean-peer', name: 'clean-peer', headed: false, createdBy: 'human' });
    await manager.start('clean-peer');
    monoClock += 120_000;

    const r2Pid = manager.memoryInputs().environments.find((e) => e.id === r2)?.tabs[0]?.pid ?? 2001;
    const cleanPid = manager.memoryInputs().environments.find((e) => e.id === 'clean-peer')?.tabs[0]?.pid ?? 2002;
    const monitor = new MemoryMonitor({
      getWindow: () => undefined,
      getOverlayHost: () => undefined,
      getPopoverHost: () => undefined,
      getTooltipHost: () => undefined,
      getManager: () => manager,
      getPlugins: () => undefined,
      store,
      getAppMetrics: () =>
        [
          { pid: r2Pid, type: 'Tab', memory: { workingSetSize: 500_000 }, cpu: { percentCPUUsage: 0 } },
          { pid: cleanPid, type: 'Tab', memory: { workingSetSize: 500_000 }, cpu: { percentCPUUsage: 0 } },
        ] as never,
      readSystemMemoryKb: async () => ({ totalKb: 16 * 1024 * 1024, freeKb: 8 * 1024 * 1024, accurate: true }),
    });
    monitor.configure({ softLimitMb: 500 });
    const pressureResult = await monitor.sweepPressure();
    assert.ok(pressureResult.hibernated.includes('clean-peer'), '压力扫描必须真实回收干净对照环境 clean-peer');
    assert.equal(pressureResult.hibernated.includes(r2), false, 'MemoryMonitor 不得休眠含未保存编辑的 r2');
    assert.equal(manager.isDormant('clean-peer'), true);
    assert.equal(manager.get(r2)?.status, 'running');

    manager.shutdown();
    managerForCleanup = undefined;
  } finally {
    managerForCleanup?.shutdown();
    store.database.close();
    await rm(dir, { recursive: true, force: true });
    uninstallHook();
  }
});

test('F07 单调时钟基准保护：非零启动耗时下从 ready 起算，缺失基准真正触发 missing-activity-baseline', async () => {
  const configs = new Map<string, EnvironmentConfig>();
  let clock = 500_000;
  const mockStore = {
    create: () => {
      throw new Error('unused');
    },
    remove: () => {},
    update: () => {
      throw new Error('unused');
    },
    configFor: (id: string) => {
      const existing = configs.get(id);
      if (existing) return existing;
      const cfg: EnvironmentConfig = {
        id,
        name: id,
        storagePath: `/tmp/mono-${id}`,
        createdBy: 'human',
        headed: false,
        order: 0,
        createdAt: new Date(clock).toISOString(),
        updatedAt: new Date(clock).toISOString(),
      };
      configs.set(id, cfg);
      return cfg;
    },
    runningSnapshot: () => ({ running: [], dormant: [] }),
    saveRunning: () => {},
    tabsFor: () => [],
    saveTabs: () => {},
    record: (e: unknown) => e,
  };

  const lifecycle = new EnvLifecycle({
    store: mockStore as never,
    prepareSession: async () => {
      clock += 10_000;
      return { session: {} as never, trustedCa: undefined };
    },
    prepareWakeSession: () => ({ session: {} as never, trustedCa: undefined }),
    clearStorageData: async () => {},
    dropNet: () => {},
    ensureDirectory: async () => {},
    wireDownloads: () => {},
    attachSessionTelemetry: () => {},
    detachNet: () => {},
    detachTelemetry: () => {},
    isNetBusy: () => false,
    createSpaceManager: (id, space) => {
      const items: TabState[] = [];
      let activeId: string | undefined;
      return {
        get size() {
          return items.length;
        },
        get activeId() {
          return activeId;
        },
        list: () => items.map((t) => ({ ...t, active: t.id === activeId })),
        create: (opts: { url?: string } = {}) => {
          const tabId = `${id}-${space}-1`;
          const state: TabState = {
            id: tabId,
            space,
            title: opts.url ?? '',
            url: opts.url ?? 'https://example.test',
            loading: false,
            audible: false,
            muted: false,
            sleeping: false,
            editDirtiness: 'clean',
            createdAt: '',
          };
          items.push(state);
          activeId = tabId;
          return { id: tabId, state } as unknown as Tab;
        },
        setThrottleBackgroundTabs: () => {},
        setLeaseActive: () => {},
        detach: () => {},
        destroy: () => {
          items.length = 0;
        },
      } as unknown as TabManager;
    },
    newTabUrl: (id) => `warren://newtab/?env=${id}`,
    decorate: (env) => env,
    selectEnv: () => {},
    clearSelectedIf: () => {},
    getSelectedId: () => undefined,
    hasLiveLease: () => false,
    clearLeaseAndShield: () => {},
    closeEnvDevTools: () => {},
    destroyAllDevTools: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    maxRunning: 4,
    idleMs: 30_000,
    monoNow: () => clock,
    waitForInitialLoad: async () => {
      clock += 5_000;
    },
  });

  // 启动耗时 15s（10s prepare + 5s waitForInitialLoad），基准必须等于 ready 时刻 515_000
  const startEntry = clock;
  await lifecycle.start('alpha');
  assert.equal(lifecycle.lastActiveMonoMs('alpha'), startEntry + 15_000, 'start 进入 ready 必须以 ready 时刻记基准');
  clock += 29_999;
  lifecycle.sweepIdle();
  assert.equal(lifecycle.isRunning('alpha'), true, 'ready + 29_999ms 不得误休眠');

  clock += 1;
  lifecycle.sweepIdle();
  assert.equal(lifecycle.isDormant('alpha'), true, 'ready + 30_000ms 到点休眠');

  // wake 后重新初始化单调基准
  clock += 100_000;
  const wakeAt = clock;
  assert.equal(lifecycle.wake('alpha'), true);
  assert.equal(lifecycle.lastActiveMonoMs('alpha'), wakeAt, 'wake 进入 ready 必须自动刷新单调活跃基准');
  clock += 29_999;
  lifecycle.sweepIdle();
  assert.equal(lifecycle.isRunning('alpha'), true);

  // 未启动环境（以及 ready 态但缺失活跃基准的事实）真正调用 reclaimDecision 断言 missing-activity-baseline
  assert.equal(lifecycle.lastActiveMonoMs('never-started'), null);
  const missingDecision = reclaimDecision(
    { ...lifecycle.reclaimFactsOf('never-started'), phase: 'ready' },
    'idle',
    clock,
  );
  assert.equal(missingDecision.allowed, false);
  assert.ok(
    missingDecision.reasons.includes('missing-activity-baseline'),
    `实际 reasons: ${JSON.stringify(missingDecision.reasons)}`,
  );
  lifecycle.shutdown();
});

void test('G1-W3 EnvLifecycle 边界锁：冷启 abort 回滚、插件代理快照回退、sleepIdleTabs 与唤醒异常回滚保留快照', async () => {
  const configs = new Map<string, EnvironmentConfig>();
  const events: string[] = [];
  const synced: Array<{ id: string; force?: boolean }> = [];
  let detachedCount = 0;
  let clock = 10_000;
  let failWakePrepare = false;
  let releasePrepare!: () => void;
  const prepareGate = new Promise<void>((resolve) => {
    releasePrepare = resolve;
  });

  const makeCfg = (id: string): EnvironmentConfig => ({
    id,
    name: id,
    storagePath: `/tmp/g1w3-${id}`,
    createdBy: 'human',
    headed: false,
    order: 0,
    createdAt: new Date(clock).toISOString(),
    updatedAt: new Date(clock).toISOString(),
  });
  configs.set('abort-env', makeCfg('abort-env'));
  configs.set('reverted-env', makeCfg('reverted-env'));
  configs.set('wake-env', makeCfg('wake-env'));
  configs.set('sleep-env', makeCfg('sleep-env'));

  const savedTabs = new Map<string, Array<{ space: 'person' | 'agent'; url: string; active: boolean }>>([
    ['wake-env', [{ space: 'person', url: 'https://keep.test/page', active: true }]],
  ]);
  const sleptTabs: string[] = [];

  const lifecycle = new EnvLifecycle({
    store: {
      create: () => {
        throw new Error('unused');
      },
      remove: () => {},
      update: (id: string) => configs.get(id)!,
      revertPluginManagedConfigs: (pluginId: string) => (pluginId === 'com.test.proxy' ? ['reverted-env'] : []),
      configFor: (id: string) => configs.get(id),
      runningSnapshot: () => ({ running: [], dormant: ['wake-env'] }),
      saveRunning: () => {},
      tabsFor: (id: string) => savedTabs.get(id) ?? [],
      saveTabs: (id: string, list: Array<{ space: 'person' | 'agent'; url: string; active: boolean }>) => {
        savedTabs.set(id, list);
      },
      record: (e: { type: string }) => {
        events.push(e.type);
        return e;
      },
    } as never,
    prepareSession: async (id) => {
      if (id === 'abort-env') await prepareGate;
      return { session: {} as never, trustedCa: undefined };
    },
    prepareWakeSession: () => {
      if (failWakePrepare) throw new Error('WAKE_PROXY_ERR');
      return { session: {} as never, trustedCa: undefined };
    },
    syncSessionNetwork: async (id, _cfg, options) => {
      synced.push({ id, force: options?.forceCloseConnections });
    },
    clearStorageData: async () => {},
    dropNet: () => {},
    ensureDirectory: async () => {},
    wireDownloads: () => {},
    attachSessionTelemetry: () => {},
    detachNet: () => {
      detachedCount += 1;
    },
    detachTelemetry: () => {},
    isNetBusy: () => false,
    createSpaceManager: (id, space) => {
      const items: TabState[] = [];
      let activeId: string | undefined;
      return {
        get size() {
          return items.length;
        },
        get activeId() {
          return activeId;
        },
        list: () => items.map((t) => ({ ...t, active: t.id === activeId })),
        create: (opts: { url?: string } = {}) => {
          const tabId = `${id}-${space}-${items.length + 1}`;
          const state: TabState = {
            id: tabId,
            space,
            title: opts.url ?? '',
            url: opts.url ?? 'https://example.test',
            loading: false,
            audible: false,
            muted: false,
            sleeping: false,
            editDirtiness: 'clean',
            createdAt: '',
          };
          items.push(state);
          activeId = tabId;
          return { id: tabId, state, loadURL: () => {} } as unknown as Tab;
        },
        sleepAllInactive: (opts?: { includeActiveIfHidden?: boolean }) => {
          const label = `${id}:${space}:${Boolean(opts?.includeActiveIfHidden)}`;
          sleptTabs.push(label);
          return 1;
        },
        setThrottleBackgroundTabs: () => {},
        setLeaseActive: () => {},
        detach: () => {},
        destroy: () => {
          items.length = 0;
        },
      } as unknown as TabManager;
    },
    newTabUrl: (id) => `warren://newtab/?env=${id}`,
    decorate: (env) => env,
    selectEnv: () => {},
    clearSelectedIf: () => {},
    getSelectedId: () => undefined,
    hasLiveLease: () => false,
    clearLeaseAndShield: () => {},
    closeEnvDevTools: () => {},
    destroyAllDevTools: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    maxRunning: 4,
    idleMs: 0,
    monoNow: () => clock,
    waitForInitialLoad: async () => {},
  });

  // 1. 冷启 abort 回滚：prepareSession 阻塞期间 stop() 立即中止并摘除 netOps，收敛后零残留
  const startPromise = lifecycle.start('abort-env');
  await new Promise((r) => setImmediate(r));
  lifecycle.stop('abort-env', 'user-stop');
  releasePrepare();
  await startPromise;
  assert.equal(lifecycle.isRunning('abort-env'), false);
  assert.equal(lifecycle.phaseOf('abort-env'), 'stopped');
  assert.ok(detachedCount >= 1);

  // 2. 插件代理快照回退：forceCloseConnections 强断复用连接并记 proxyReverted 事件
  const reverted = await lifecycle.revertPluginManagedConfigs('com.test.proxy');
  assert.deepEqual(reverted, ['reverted-env']);
  assert.deepEqual(synced, [{ id: 'reverted-env', force: true }]);
  assert.ok(events.includes('environment.proxyReverted'));

  // 3. wake 同步准备异常回滚：标记 failed (stage=restore)，不覆盖既有标签快照
  failWakePrepare = true;
  assert.throws(() => lifecycle.wake('wake-env'), /WAKE_PROXY_ERR/);
  assert.equal(lifecycle.isRunning('wake-env'), false);
  assert.equal(lifecycle.runtimeOf('wake-env').phase, 'failed');
  assert.equal(lifecycle.runtimeOf('wake-env').failureStage, 'restore');
  assert.deepEqual(savedTabs.get('wake-env'), [{ space: 'person', url: 'https://keep.test/page', active: true }]);

  // 4. sleepIdleTabs：对未持权运行环境的隐藏空间透传 includeActiveIfHidden: true
  await lifecycle.start('sleep-env');
  const sleptCount = lifecycle.sleepIdleTabs('sleep-env');
  assert.equal(sleptCount, 2);
  assert.deepEqual(sleptTabs, ['sleep-env:person:true', 'sleep-env:agent:false']);

  lifecycle.shutdown();
});
