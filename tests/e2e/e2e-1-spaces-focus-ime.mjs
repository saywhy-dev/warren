/**
 * E2E-1：多环境存储隔离 / 双 Space 独立标签 / 真实 page-preload 脏页探针 + 休眠守卫 /
 *        真实 InputShield 遮罩接管按钮中断在途动作 / 真实渲染层（warren-app:// + preload.cjs）
 *        验证 app:invalidated 单轨、stageReplaced inert 阻断快捷键与中文 IME 组合态守卫。
 *
 * 预算：60s（首行注册隔离校验与内层看门狗，Chromium 吞 SIGALRM）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, protocol, WebContentsView } from 'electron';
import { APP_PROTOCOL_SCHEME } from '../../src/main/app-protocol.ts';
import { closeDatabases } from '../../src/main/db.ts';
import { reclaimDecision } from '../../src/main/domain/reclaim-policy.ts';
import { LeaseCoordinator } from '../../src/main/env/lease-coordinator.ts';
import { runHibernateWithGuard } from '../../src/main/env/lifecycle-reclaim.ts';
import { EnvSessionFactory } from '../../src/main/env/session-factory.ts';
import { InputShield } from '../../src/main/input-shield.ts';
import { Store } from '../../src/main/store.ts';
import { selectSleepableTabIds } from '../../src/main/tab-sleep-policy.ts';
import { TabManager } from '../../src/main/tabs.ts';
import { WindowLayerManager } from '../../src/main/ui/layer-manager.ts';
import { REPO_ROOT, assertSuiteIsolatedHome, emitE2eReport, installInnerWatchdog, waitFor } from './e2e-harness.mjs';
import { createRealRendererProbe } from './e2e-renderer-helpers.mjs';
import { startTargetHttpServer } from './e2e-servers.mjs';

assertSuiteIsolatedHome();
const clearWatchdog = installInnerWatchdog('e2e-1-spaces-focus-ime', 60_000, app);
app.on('window-all-closed', () => {});

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_PROTOCOL_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
  {
    scheme: 'warren-plugin',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

/** @param {() => void} count */
function makeAsserter(count) {
  return {
    equal(actual, expected, msg) {
      count();
      assert.equal(actual, expected, msg);
    },
    deepEqual(actual, expected, msg) {
      count();
      assert.deepEqual(actual, expected, msg);
    },
    ok(value, msg) {
      count();
      assert.ok(value, msg);
    },
  };
}

/** @param {import('electron').Session} ses @param {string} url @param {string} key @param {string} val */
async function setAndReadLocalStorage(ses, url, key, val) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { session: ses, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  try {
    await win.loadURL(url);
    if (val !== '') {
      await win.webContents.executeJavaScript(`localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(val)})`);
    }
    return await win.webContents.executeJavaScript(`localStorage.getItem(${JSON.stringify(key)})`);
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

/** @param {string} url */
function createFakeController(url) {
  return /** @type {import('../../src/main/browser/controller.ts').BrowserController} */ (
    /** @type {unknown} */ ({
      currentUrl: () => url,
      detach: () => {},
      dispose: () => {},
      onChanged: () => {},
      syncAttached: () => {},
    })
  );
}

/** @param {BrowserWindow} win @param {WindowLayerManager} layers @param {import('electron').Session} ses @param {'person' | 'agent'} space @param {string} envId */
function makeTabManager(win, layers, ses, space, envId) {
  const realPagePreload = path.join(REPO_ROOT, '.vite', 'build', 'page-preload.cjs');
  const viewCtor = /** @type {import('../../src/main/tab-entity.ts').WebContentsViewConstructor} */ (
    class RealPreloadWebContentsView extends WebContentsView {
      /** @param {Electron.WebContentsViewConstructorOptions} opts */
      constructor(opts) {
        super({
          ...opts,
          webPreferences: {
            ...opts?.webPreferences,
            preload: realPagePreload,
          },
        });
      }
    }
  );
  return new TabManager({
    envId,
    space,
    window: win,
    layers,
    session: ses,
    viewCtor,
    getViewport: () => ({ x: 0, y: 0, width: 960, height: 640 }),
    isViewportReady: () => true,
    onChanged: () => {},
    onViewChanged: () => {},
    onEmpty: () => {},
    onEvent: () => {},
    createController: () => createFakeController('about:blank'),
    onTabDestroyed: () => {},
  });
}

async function run() {
  let assertions = 0;
  const check = makeAsserter(() => (assertions += 1));
  const startedAt = Date.now();
  const baseTmp = mkdtempSync(path.join(os.tmpdir(), 'warren-e2e1-'));
  const coreDir = path.join(baseTmp, 'core');
  mkdirSync(coreDir, { recursive: true });
  /** @type {Awaited<ReturnType<typeof startTargetHttpServer>> | undefined} */
  let target;
  /** @type {Store | undefined} */
  let store;
  /** @type {BrowserWindow | undefined} */
  let hostWin;
  /** @type {TabManager | undefined} */
  let personTabs;
  /** @type {TabManager | undefined} */
  let agentTabs;
  /** @type {InputShield | undefined} */
  let shield;
  /** @type {Awaited<ReturnType<typeof createRealRendererProbe>> | undefined} */
  let rendererProbe;
  /** @type {((ev: Electron.IpcMainEvent) => void) | undefined} */
  let dirtyListener;
  /** @type {number[]} */
  const ports = [];
  let exitCode = 0;

  try {
    target = await startTargetHttpServer();
    ports.push(target.port);

    store = new Store(coreDir);
    await store.load();
    const envA = store.create({ id: 'env-a', name: 'E2E Env A', startUrl: target.url });
    const envB = store.create({ id: 'env-b', name: 'E2E Env B', startUrl: target.url });
    const factory = new EnvSessionFactory({ store, onChange: () => {} });

    // ① 多环境存储（Cookie / localStorage）0 串读
    const sesA = factory.sessionOf(envA.id);
    const sesB = factory.sessionOf(envB.id);
    await sesA.cookies.set({ url: target.url, name: 'sid', value: 'token-env-a', path: '/' });
    const cookiesA = await sesA.cookies.get({ url: target.url });
    const cookiesB = await sesB.cookies.get({ url: target.url });
    check.equal(cookiesA.find((c) => c.name === 'sid')?.value, 'token-env-a', 'env-a 应读到自身 Cookie');
    check.equal(cookiesB.length, 0, 'env-b 不得串读 env-a Cookie');

    const lsA = await setAndReadLocalStorage(sesA, `${target.url}/storage`, 'ws_key', 'val-a');
    const lsB = await setAndReadLocalStorage(sesB, `${target.url}/storage`, 'ws_key', '');
    check.equal(lsA, 'val-a', 'env-a localStorage 写入应成功');
    check.equal(lsB, null, 'env-b 不得串读 env-a localStorage');

    // ② 同一环境 person / agent 双 Space 标签集独立且共享登录态
    hostWin = new BrowserWindow({
      show: false,
      width: 1024,
      height: 700,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    const layers = new WindowLayerManager(hostWin, 8);
    personTabs = makeTabManager(hostWin, layers, sesA, 'person', envA.id);
    agentTabs = makeTabManager(hostWin, layers, sesA, 'agent', envA.id);

    // 接入真实 page:edit-dirty IPC → TabManager.markEditedByWebContentsId
    dirtyListener = (ev) => {
      personTabs?.markEditedByWebContentsId(ev.sender.id);
      agentTabs?.markEditedByWebContentsId(ev.sender.id);
    };
    ipcMain.on('page:edit-dirty', dirtyListener);

    const pTab1 = personTabs.create({ url: `${target.url}/storage` });
    const pTab2 = personTabs.create({ url: `${target.url}/dirty-form` });
    const pTab3 = personTabs.create({ url: `${target.url}/storage?n=3` });
    personTabs.create({ url: `${target.url}/storage?n=4` });
    const pTab5 = personTabs.create({ url: `${target.url}/storage?n=5` });
    const aTab1 = agentTabs.create({ url: `${target.url}/storage?space=agent` });

    check.equal(personTabs.size, 5, 'person Space 应有 5 个独立标签');
    check.equal(agentTabs.size, 1, 'agent Space 应有 1 个独立标签');
    check.equal(
      personTabs.list().some((t) => t.id === aTab1.id),
      false,
      'person 标签集不得混入 agent 标签',
    );
    const agentCookies = await sesA.cookies.get({ url: target.url });
    check.equal(agentCookies.find((c) => c.name === 'sid')?.value, 'token-env-a', '双 Space 共享同一环境登录态');

    // ③ 真实 page-preload 脏页探针 + 休眠守卫（加载 dirty-form 并输入内容 → editDirtiness 跃迁为 edited）
    const pTab2Wc = pTab2.webContents;
    assert.ok(pTab2Wc, 'dirty-form 标签应有活跃 WebContents');
    assertions += 1;
    await waitFor(
      () => (!pTab2Wc.isDestroyed() ? pTab2Wc.getURL() : ''),
      (u) => u.includes('/dirty-form'),
      5_000,
    );
    await waitFor(
      () => (!pTab2Wc.isDestroyed() && !pTab2Wc.isLoading() ? true : false),
      (ok) => ok === true,
      5_000,
    );
    await pTab2Wc.executeJavaScript(`(() => {
      const inp = document.getElementById('title');
      if (!inp) return false;
      inp.focus();
      inp.value = 'unsaved-draft';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    const dirtinessAfter = await waitFor(
      () => personTabs?.list().find((t) => t.id === pTab2.id)?.editDirtiness,
      (d) => d === 'edited',
      3_000,
    );
    check.equal(dirtinessAfter, 'edited', '真实表单 input 必须通过 page-preload 标脏为 edited');

    const nowMono = 100_000;
    const sleepResult = selectSleepableTabIds(
      personTabs.list().map((t) => ({ id: t.id, state: t, editDirtiness: t.editDirtiness ?? 'clean' })),
      {
        envId: envA.id,
        activeId: pTab1.id,
        spaceVisible: true,
        spaceAttached: true,
        leaseActive: false,
        idleThresholdMs: 10_000,
        now: nowMono,
        lastActiveMonoMs: () => nowMono - 60_000,
        options: { envPhase: 'ready' },
      },
    );
    check.equal(sleepResult.ids.includes(pTab2.id), false, '脏编辑标签必须免自动休眠');
    check.ok(sleepResult.ids.includes(pTab3.id) && sleepResult.ids.includes(pTab5.id), '干净后台标签可自动休眠');

    // 通过真实 runHibernateWithGuard 校验未保存编辑拒绝无 discardUnsaved 休眠
    const guardRes = runHibernateWithGuard(
      /** @type {import('../../src/main/env/lifecycle-reclaim.ts').LifecycleReclaimHost} */ (
        /** @type {unknown} */ ({
          getConfig: (id) => store?.configFor(id),
          getSpaces: (id) => (id === envA.id ? { person: personTabs, agent: agentTabs } : undefined),
          isDormant: () => false,
          getSelectedId: () => undefined,
          isPinned: () => false,
          capacity: { activeRunIdOf: () => 'run-1' },
          getActiveRunId: () => 'run-1',
          hasLiveLease: () => false,
          hasManagedSession: () => false,
          inFlightCommands: () => 0,
          isNetBusy: () => false,
          phaseOf: () => 'ready',
          recordEvent: () => {},
          teardownSpaces: () => {},
          addDormant: () => {},
          deleteLastActive: () => {},
          clearTabSnapshot: () => {},
          rememberRunning: () => {},
          emitEnvStatus: () => {},
          onChange: () => {},
          monoNow: () => nowMono,
          recordRuntime: () => {},
        })
      ),
      envA.id,
      'manual',
      { discardUnsaved: false },
    );
    check.equal(guardRes.ok, false, 'runHibernateWithGuard 必须拒绝含脏编辑环境的无 token 休眠');
    check.equal(guardRes.blockedReason, 'unsaved-edits', '阻塞原因必须标记为 unsaved-edits');
    check.equal(guardRes.dirtyTabCount, 1, '脏标签计数必须为 1');
    check.ok(typeof guardRes.confirmToken === 'string' && guardRes.confirmToken.length > 0, '必须签发 confirmToken');

    const envDirtyDecision = reclaimDecision(
      {
        envId: envA.id,
        phase: 'ready',
        lastActiveMonoMs: nowMono - 60_000,
        idleThresholdMs: 10_000,
        isSelected: false,
        isPinned: false,
        hasActiveLease: false,
        hasManagedSession: false,
        inFlightCommands: 0,
        isAudible: false,
        isAnyActiveTabLoading: false,
        hasActiveNetSession: false,
        dirtyTabStates: ['clean', 'edited'],
      },
      'idle',
      nowMono,
    );
    check.equal(envDirtyDecision.allowed, false);

    // ④ 真实 InputShield 遮罩按钮点击（warren-action://takeover → onTakeover）中断在途慢动作
    let takeoverCalls = 0;
    const lease = new LeaseCoordinator({
      getEnvironment: (id) => store?.get(id),
      getConfig: (id) => store?.configFor(id),
      getControlPolicy: () => 'auto',
      getSpaceManager: (id, space) => (id === envA.id ? (space === 'agent' ? agentTabs : personTabs) : undefined),
      getSelectedId: () => envA.id,
      getActiveSpace: () => 'agent',
      getViewVisible: () => true,
      getPageBounds: () => ({ x: 0, y: 0, width: 960, height: 640 }),
      getViewportSize: () => ({ width: 960, height: 640 }),
      selectSpaceView: () => {},
      restoreDisplayedFocus: () => {},
      touch: () => {},
      recordEvent: () => {},
      onChange: () => {},
      emitBusEvent: () => {},
      createShield: (_id, onTakeover, onFinish, onOpenInspector) => {
        shield = new InputShield({
          layers,
          onTakeover: () => {
            takeoverCalls += 1;
            onTakeover();
          },
          onFinish,
          onOpenInspector,
        });
        return shield;
      },
      attachAndRaiseShield: (s, bounds) => {
        layers.setSlot('shield', /** @type {InputShield} */ (s).view, { visible: true, bounds });
        layers.restack();
      },
      detachShield: () => {
        layers.setSlot('shield', undefined);
      },
      hasBackgroundHost: () => true,
    });

    const acquired = lease.acquire(envA.id, 'agent', 'agent-e2e', 'agent');
    check.ok(Boolean(acquired.leaseId), '应成功获取 Agent 租约');
    assert.ok(shield, 'InputShield 实例必须已创建');
    assertions += 1;
    const shieldWc = shield.view.webContents;
    await waitFor(
      () => (!shieldWc.isDestroyed() && !shieldWc.isLoading() ? true : false),
      (ok) => ok === true,
      5_000,
    );

    // 显式 Promise barrier 模拟在途 Agent 动作，中途点击真实遮罩「接管」按钮
    /** @type {() => void} */
    let releaseBarrier = () => {};
    const barrier = new Promise((resolve) => {
      releaseBarrier = () => resolve(undefined);
    });
    const inFlightAction = (async () => {
      await barrier;
      lease.assertWritable(envA.id, acquired.leaseId);
    })();
    await shieldWc.executeJavaScript(`(() => {
      const btn = document.querySelector('a.takeover-btn');
      if (!btn) throw new Error('TAKEOVER_BTN_MISSING');
      btn.click();
    })()`);
    await waitFor(
      () => takeoverCalls,
      (n) => n === 1,
      3_000,
    );
    releaseBarrier();
    await assert.rejects(() => inFlightAction, /takeover|接管|租约|lease/i);
    assertions += 1;
    check.equal(takeoverCalls, 1, '真实遮罩接管按钮必须触发 onTakeover 一次');
    check.equal(lease.controlSummary(envA.id).state, 'human-takeover', '控制态必须切为 human-takeover');

    // ⑤ 真实渲染层（warren-app:// + .vite/build/preload.cjs + .vite/renderer/main_window/）
    rendererProbe = await createRealRendererProbe({
      envId: envA.id,
      envName: 'E2E Env A',
      startUrl: `${target.url}/dirty-form`,
    });
    const rWc = rendererProbe.win.webContents;
    const rendererErrors = [];
    rWc.on('console-message', (ev) => {
      if (ev?.level === 'error') rendererErrors.push(String(ev.message ?? ''));
    });
    const addrReady = await waitFor(
      () => rWc.executeJavaScript(`Boolean(document.querySelector('input[aria-label="地址栏"]'))`).catch(() => false),
      (ok) => ok === true,
      4_000,
    );
    if (!addrReady) {
      const diag = await rWc
        .executeJavaScript(
          `({ url: location.href, text: document.body.innerText.slice(0, 400), inputs: [...document.querySelectorAll('input')].map(i => i.getAttribute('aria-label') || i.placeholder) })`,
        )
        .catch(() => ({}));
      throw new Error(`地址栏未挂载: ${JSON.stringify({ diag, rendererErrors })}`);
    }
    check.equal(addrReady, true, '真实渲染层必须成功挂载地址栏');

    // 5a) app:invalidated 单轨真实跨进程通知驱动 browser:getZoom / browser:getViewportPreset 重拉
    // 先等待首轮拉取完成，再发 app:invalidated 精确验证增量重拉
    await waitFor(
      () => (rendererProbe?.counts['browser:getZoom'] ?? 0) >= 1,
      (ok) => ok === true,
      4_000,
    );
    const zoomBefore = rendererProbe.counts['browser:getZoom'] ?? 0;
    const presetBefore = rendererProbe.counts['browser:getViewportPreset'] ?? 0;
    rWc.send('app:invalidated', { scope: 'pagePrefs', envId: envA.id });
    const zoomRefetched = await waitFor(
      () => (rendererProbe?.counts['browser:getZoom'] ?? 0) > zoomBefore,
      (ok) => ok === true,
      4_000,
    );
    const presetRefetched = await waitFor(
      () => (rendererProbe?.counts['browser:getViewportPreset'] ?? 0) > presetBefore,
      (ok) => ok === true,
      4_000,
    );
    check.equal(zoomRefetched, true, 'app:invalidated pagePrefs 必须驱动真实 browser:getZoom 重拉');
    check.equal(presetRefetched, true, 'app:invalidated pagePrefs 必须驱动真实 browser:getViewportPreset 重拉');

    // 5b) 中文 IME 组合态 Enter/Escape 绝不触发 browser:humanNavigate；非组合态 Enter 负对照必须触发
    const navTarget = `${target.url}/storage`;
    rendererProbe.humanNavigateCalls.length = 0;
    await rWc.executeJavaScript(`(() => {
      const inp = document.querySelector('input[aria-label="地址栏"]');
      if (!inp) throw new Error('ADDR_MISSING');
      inp.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, ${JSON.stringify(navTarget)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 120));
    check.equal(rendererProbe.humanNavigateCalls.length, 0, 'IME 组合态 Enter/Escape 绝不得触发 browser:humanNavigate');

    await rWc.executeJavaScript(`(() => {
      const inp = document.querySelector('input[aria-label="地址栏"]');
      if (!inp) throw new Error('ADDR_MISSING');
      inp.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, ${JSON.stringify(navTarget)});
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false, bubbles: true, cancelable: true }));
    })()`);
    const navTriggered = await waitFor(
      () => (rendererProbe?.humanNavigateCalls.length ?? 0) >= 1,
      (ok) => ok === true,
      3_000,
    );
    check.equal(navTriggered, true, '非组合态 Enter 必须真实触发 browser:humanNavigate IPC');

    // 5c) stageReplaced（打开真实设置页）后快捷键被阻断
    const tabCreateBefore = rendererProbe.tabCreateCalls.length;
    await rWc.executeJavaScript(`(() => {
      const btn = document.querySelector('button[aria-label="设置"]');
      if (!btn) throw new Error('SETTINGS_BTN_MISSING');
      btn.click();
    })()`);
    await waitFor(
      () => rWc.executeJavaScript(`Boolean(document.querySelector('[data-setting-id]'))`).catch(() => false),
      (ok) => ok === true,
      4_000,
    );
    await rWc.executeJavaScript(`(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', metaKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', metaKey: true, bubbles: true, cancelable: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 120));
    check.equal(
      rendererProbe.tabCreateCalls.length,
      tabCreateBefore,
      'stageReplaced 设置页期间不得触发后台舞台新建标签快捷键',
    );
    check.equal(rendererErrors.length, 0, `e2e-1 严禁出现渲染层未捕获错误: ${rendererErrors.join(' | ')}`);

    emitE2eReport({
      ok: true,
      suite: 'e2e-1-spaces-focus-ime',
      assertions,
      elapsedMs: Date.now() - startedAt,
      ports,
      spawnedPids: [],
    });
  } catch (err) {
    exitCode = 1;
    console.error('[e2e-1] FAILED:', err);
    emitE2eReport({
      ok: false,
      suite: 'e2e-1-spaces-focus-ime',
      assertions,
      elapsedMs: Date.now() - startedAt,
      ports,
      spawnedPids: [],
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (dirtyListener) ipcMain.removeListener('page:edit-dirty', dirtyListener);
    try {
      rendererProbe?.dispose();
    } catch (err) {
      console.warn('[e2e-1] rendererProbe dispose err:', err);
    }
    try {
      shield?.destroy();
    } catch (err) {
      console.warn('[e2e-1] shield destroy err:', err);
    }
    try {
      personTabs?.destroy();
      agentTabs?.destroy();
    } catch (err) {
      console.warn('[e2e-1] tabs destroy err:', err);
    }
    try {
      if (hostWin && !hostWin.isDestroyed()) hostWin.destroy();
    } catch (err) {
      console.warn('[e2e-1] hostWin destroy err:', err);
    }
    try {
      closeDatabases();
    } catch (err) {
      console.warn('[e2e-1] db close err:', err);
    }
    await target?.close();
    rmSync(baseTmp, { recursive: true, force: true });
    clearWatchdog();
    app.exit(exitCode);
  }
}

app
  .whenReady()
  .then(run)
  .catch((err) => {
    console.error('[e2e-1] UNCAUGHT:', err);
    clearWatchdog();
    app.exit(1);
  });
