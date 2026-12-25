import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { BrowserWindow, WebContents, WebContentsView } from 'electron';
import type { BrowserController } from '../src/main/browser/controller.ts';
import { makeEvent } from '../src/main/domain/environment.ts';
import type { EnvironmentSpaces } from '../src/main/env/lifecycle.ts';
import { PageOps, resolveContextMenuIntent, type PageOpsTabManagerLike } from '../src/main/env/page-ops.ts';
import { EnvViewCoordinator } from '../src/main/env/view-coordinator.ts';
import { Store } from '../src/main/store.ts';
import type { Tab, TabListItem, TabManager } from '../src/main/tabs.ts';
import type { BackgroundHostLike } from '../src/main/ui/background-host.ts';
import { WindowLayerManager } from '../src/main/ui/layer-manager.ts';
import type {
  DomainPref,
  DownloadItemInfo,
  EventRecord,
  FindInPageResult,
  NavigationAction,
  SpaceId,
  TabRef,
  TabState,
  ViewportPresetId,
  ViewportRect,
  WindowSurfaceState,
} from '../src/shared/types.ts';

class FakeNativeImage {
  #width: number;
  #height: number;
  #dataUrl: string;

  constructor(dataUrl = 'data:image/png;base64,OK', width = 320, height = 200) {
    this.#dataUrl = dataUrl;
    this.#width = width;
    this.#height = height;
  }

  isEmpty(): boolean {
    return false;
  }

  getSize(): { width: number; height: number } {
    return { width: this.#width, height: this.#height };
  }

  resize(opts: { width: number }): FakeNativeImage {
    return new FakeNativeImage(`${this.#dataUrl}@w${opts.width}`, opts.width, this.#height);
  }

  toDataURL(): string {
    return this.#dataUrl;
  }
}

function makeFakeWebContents(initialUrl = 'https://example.test/page') {
  let zoom = 1;
  let url = initialUrl;
  let title = 'Example Page';
  const calls: string[] = [];
  const findCalls: Array<{ text: string; opts: { forward?: boolean; findNext?: boolean } }> = [];
  const savedPaths: Array<{ path: string; type: string }> = [];
  const downloadedUrls: string[] = [];
  const copiedImages: Array<{ x: number; y: number }> = [];
  let captureCalls = 0;

  const wc = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isFocused: () => true,
    getURL: () => url,
    setURL: (next: string) => {
      url = next;
    },
    getTitle: () => title,
    setTitle: (next: string) => {
      title = next;
    },
    getZoomFactor: () => zoom,
    setZoomFactor: (next: number) => {
      zoom = next;
      calls.push(`zoom:${next}`);
    },
    findInPage: (text: string, opts: { forward?: boolean; findNext?: boolean }) => {
      findCalls.push({ text, opts });
    },
    stopFindInPage: (action: string) => {
      calls.push(`stopFind:${action}`);
    },
    print: () => {
      calls.push('print');
    },
    savePage: async (filePath: string, saveType: string) => {
      savedPaths.push({ path: filePath, type: saveType });
    },
    copyImageAt: (x: number, y: number) => {
      copiedImages.push({ x, y });
    },
    downloadURL: (targetUrl: string) => {
      downloadedUrls.push(targetUrl);
    },
    undo: () => calls.push('edit:undo'),
    redo: () => calls.push('edit:redo'),
    cut: () => calls.push('edit:cut'),
    copy: () => calls.push('edit:copy'),
    paste: () => calls.push('edit:paste'),
    selectAll: () => calls.push('edit:selectAll'),
    focus: () => calls.push('focus'),
    invalidate: () => {},
    navigationHistory: {
      canGoBack: () => true,
      canGoForward: () => false,
    },
    capturePage: async () => {
      captureCalls += 1;
      return new FakeNativeImage(`data:image/png;base64,${url}`);
    },
  });

  return {
    wc,
    calls,
    findCalls,
    savedPaths,
    downloadedUrls,
    copiedImages,
    getCaptureCalls: () => captureCalls,
  };
}

function makeFakeController(initialUrl = 'https://example.test/page') {
  const navCalls: string[] = [];
  const viewportCalls: Array<{ preset: ViewportPresetId; scale: number }> = [];
  const controller = {
    navigationState: () => ({
      url: initialUrl,
      canGoBack: true,
      canGoForward: false,
      loading: false,
    }),
    goBack: () => navCalls.push('back'),
    goForward: () => navCalls.push('forward'),
    reload: async () => {
      navCalls.push('reload');
    },
    hardReload: async () => {
      navCalls.push('hardReload');
    },
    navigate: async (url: string) => {
      navCalls.push(`goto:${url}`);
      return { url };
    },
    setViewportPreset: async (preset: ViewportPresetId, scale: number) => {
      viewportCalls.push({ preset, scale });
    },
    emulateFocus: async () => {},
    clearEmulatedFocus: async () => {},
  };
  return { controller, navCalls, viewportCalls };
}

test('PageOps：缩放、视口预设、查找、导航、下载/打印/另存为与右键菜单安全意图分发（零 WindowLayerManager 依赖）', async () => {
  const domainPrefs = new Map<string, DomainPref>();
  const events: EventRecord[] = [];
  const findResults: FindInPageResult[] = [];
  const geometryCalls: Array<{ envId: string; space: SpaceId }> = [];
  const domainPrefsChangedCalls: string[] = [];
  const newTabs: Array<{ envId: string; url?: string; space?: SpaceId }> = [];
  const inspectCalls: Array<{ envId: string; space: SpaceId; x: number; y: number }> = [];
  const clipboardWrites: string[] = [];
  const revealedPaths: string[] = [];
  let changeCount = 0;
  let canNavigate = true;
  let agentWritable = true;
  let pickedMenuId: string | null = null;

  const fakeWc = makeFakeWebContents('https://app.example.test/dashboard');
  const fakeCtrl = makeFakeController('https://app.example.test/dashboard');
  const tabState: TabState = {
    id: 't1',
    space: 'person',
    title: 'Dashboard',
    url: 'https://app.example.test/dashboard',
    loading: false,
    audible: false,
    muted: false,
    documentVersion: 1,
    createdAt: '2026-12-25T00:00:00.000Z',
  };
  const fakeTab = { id: 't1', space: 'person', state: tabState, webContents: fakeWc.wc } as unknown as Tab;
  const setViewportCalls: ViewportRect[] = [];
  const reloadCalls: Array<{ ref: TabRef; hard?: boolean; expectedDocumentVersion?: number }> = [];

  const mgr: PageOpsTabManagerLike = {
    activeId: 't1',
    active: () => fakeTab,
    peekActive: () => fakeTab,
    peekController: () => fakeCtrl.controller as unknown as BrowserController,
    controller: () => fakeCtrl.controller as unknown as BrowserController,
    controllerFor: () => fakeCtrl.controller as unknown as BrowserController,
    activeState: () => ({ ...tabState, active: true }),
    setViewport: (rect) => setViewportCalls.push(rect),
    reload: (ref, opts) => {
      reloadCalls.push({ ref, ...opts });
      return { ...tabState, documentVersion: (tabState.documentVersion ?? 1) + 1, active: true } as TabListItem;
    },
  };

  const sampleDownloads: DownloadItemInfo[] = [
    {
      downloadId: 'dl-1',
      envId: 'alpha',
      filename: 'report.pdf',
      url: 'https://app.example.test/report.pdf',
      savePath: '/tmp/report.pdf',
      state: 'completed',
      receivedBytes: 128,
      totalBytes: 128,
      startedAt: '2026-12-25T00:00:00.000Z',
    },
  ];

  const pageOps = new PageOps({
    store: {
      domainPref: (envId, origin) => domainPrefs.get(`${envId}:${origin}`),
      setDomainPref: (envId, origin, patch) => {
        const key = `${envId}:${origin}`;
        const prev = domainPrefs.get(key) ?? { envId, origin, zoomFactor: 1, updatedAt: '2026-12-25T00:00:00.000Z' };
        const next: DomainPref = {
          envId,
          origin,
          zoomFactor: patch.zoomFactor ?? prev.zoomFactor,
          viewportPreset: patch.viewportPreset === null ? undefined : (patch.viewportPreset ?? prev.viewportPreset),
          updatedAt: '2026-12-25T00:00:00.000Z',
        };
        domainPrefs.set(key, next);
        return next;
      },
      record: (event) => {
        events.push(event);
        return event;
      },
    },
    getSpaceManager: (_id, space) => (space === 'person' || space === 'agent' ? mgr : undefined),
    getActiveSpace: () => 'person',
    getContainerRect: () => ({ x: 100, y: 80, width: 1200, height: 800 }),
    onGeometryChanged: (envId, space) => geometryCalls.push({ envId, space }),
    ensureController: () => fakeCtrl.controller as unknown as BrowserController,
    newTab: (envId, url, _opts, space) => {
      newTabs.push({ envId, url, space });
      return { ...tabState, id: `new-${newTabs.length}`, url: url ?? '', active: true } as TabListItem;
    },
    inspectAt: (envId, space, x, y) => inspectCalls.push({ envId, space, x, y }),
    leases: {
      assertHumanAgentWritable: () => {
        if (!agentWritable) throw Object.assign(new Error('ENV_BUSY'), { code: 'ENV_BUSY' });
      },
      canHumanNavigate: () => canNavigate,
    },
    onChange: () => {
      changeCount += 1;
    },
    onDomainPrefsChanged: (envId) => {
      domainPrefsChangedCalls.push(envId);
    },
    onFindResult: (res) => findResults.push(res),
    platform: {
      saveDialog: async () => ({ canceled: false, filePath: '/tmp/saved.html' }),
      writeClipboardText: (text) => clipboardWrites.push(text),
      showItemInFolder: (filePath) => revealedPaths.push(filePath),
      popupNativeMenu: async () => pickedMenuId,
      listDownloads: (envId) => (envId ? sampleDownloads.filter((d) => d.envId === envId) : sampleDownloads),
      getDownloadPath: (id) => sampleDownloads.find((d) => d.downloadId === id)?.savePath,
    },
  });

  // 1. 缩放与按域持久化（同步触发 onDomainPrefsChanged 防 WorkspaceStream 净变化去重吞掉）
  assert.deepEqual(pageOps.setZoom('alpha', 'person', 'in'), { factor: 1.1 });
  assert.deepEqual(pageOps.getZoom('alpha', 'person'), { factor: 1.1 });
  assert.equal(domainPrefs.get('alpha:https://app.example.test')?.zoomFactor, 1.1);
  assert.equal(domainPrefsChangedCalls.length, 1);
  assert.deepEqual(pageOps.setZoom('alpha', 'person', 9), { factor: 5 });
  assert.deepEqual(pageOps.setZoom('alpha', 'person', 'reset'), { factor: 1 });
  assert.equal(domainPrefsChangedCalls.length, 3);

  // 2. 视口预设与几何调和窄回调
  await pageOps.setViewportPreset('alpha', 'person', 'mobile-390');
  assert.deepEqual(pageOps.getViewportPreset('alpha', 'person'), { preset: 'mobile-390' });
  assert.equal(domainPrefs.get('alpha:https://app.example.test')?.viewportPreset, 'mobile-390');
  assert.equal(domainPrefsChangedCalls.length, 4);
  assert.ok(setViewportCalls.length >= 1);
  assert.deepEqual(geometryCalls.at(-1), { envId: 'alpha', space: 'person' });
  pageOps.applyOriginZoom('alpha', fakeTab, 'https://app.example.test/dashboard');
  assert.equal(domainPrefsChangedCalls.length, 5);
  assert.ok(geometryCalls.length >= 2);
  await pageOps.setViewportPreset('alpha', 'person', 'auto');
  assert.equal(domainPrefs.get('alpha:https://app.example.test')?.viewportPreset, undefined);
  assert.equal(domainPrefsChangedCalls.length, 6);
  pageOps.clearEnvPresets('alpha');
  assert.deepEqual(pageOps.getViewportPreset('alpha', 'person'), { preset: 'auto' });

  // 3. 页内查找与清除
  pageOps.findInPage('alpha', 'person', 'hello', { forward: false, findNext: true });
  assert.deepEqual(fakeWc.findCalls, [{ text: 'hello', opts: { forward: false, findNext: true } }]);
  pageOps.findInPage('alpha', 'person', '');
  assert.equal(findResults.at(-1)?.matches, 0);
  pageOps.stopFindInPage('alpha', 'person');
  assert.ok(fakeWc.calls.filter((c) => c.startsWith('stopFind:')).length >= 2);

  // 4. 导航、危险 URL 拦截与 Agent 写入门控
  assert.equal(pageOps.navState('alpha', 'person')?.url, 'https://app.example.test/dashboard');
  pageOps.humanNavigate('alpha', { kind: 'goto', url: 'https://ok.example.test/' }, 'person');
  assert.ok(fakeCtrl.navCalls.includes('goto:https://ok.example.test/'));
  assert.throws(
    () => pageOps.humanNavigate('alpha', { kind: 'goto', url: 'javascript:alert(1)' } as NavigationAction, 'person'),
    { code: 'BAD_REQUEST' },
  );
  agentWritable = false;
  assert.throws(() => pageOps.humanNavigate('alpha', { kind: 'reload' }, 'agent'), { code: 'ENV_BUSY' });
  await assert.rejects(() => pageOps.reloadTab('alpha', 'agent', 't1'), { code: 'ENV_BUSY' });
  agentWritable = true;
  await pageOps.reloadTab('alpha', 'person', 't1', { hard: true, expectedDocumentVersion: 1 });
  assert.deepEqual(reloadCalls, [{ ref: 't1', hard: true, expectedDocumentVersion: 1 }]);

  // 5. 下载、打印、另存为
  assert.equal(pageOps.downloads('alpha').length, 1);
  assert.equal(pageOps.downloads('beta').length, 0);
  pageOps.revealDownload('dl-1');
  assert.deepEqual(revealedPaths, ['/tmp/report.pdf']);
  pageOps.printPage('alpha', 'person');
  assert.ok(fakeWc.calls.includes('print'));
  const saved = await pageOps.savePageAs('alpha', 'person');
  assert.deepEqual(saved, { saved: true, path: '/tmp/saved.html' });
  assert.equal(fakeWc.savedPaths[0]?.type, 'HTMLComplete');

  // 6. 右键菜单纯意图解析与分发：拦截非法协议，放行合法 view-source:
  assert.equal(
    resolveContextMenuIntent('link:openTab', {
      x: 10,
      y: 20,
      pageURL: 'https://app.example.test/',
      linkURL: 'javascript:alert(1)',
      canNavigate: true,
    }).kind,
    'blocked',
  );
  assert.equal(
    resolveContextMenuIntent('page:viewSource', {
      x: 10,
      y: 20,
      pageURL: 'file:///etc/passwd',
      canNavigate: true,
    }).kind,
    'blocked',
  );
  assert.deepEqual(
    resolveContextMenuIntent('page:viewSource', {
      x: 10,
      y: 20,
      pageURL: 'https://app.example.test/page',
      canNavigate: true,
    }),
    { kind: 'openTab', url: 'view-source:https://app.example.test/page' },
  );
  assert.deepEqual(
    resolveContextMenuIntent('link:openTab', {
      x: 10,
      y: 20,
      pageURL: 'https://app.example.test/',
      linkURL: 'https://next.example.test/',
      canNavigate: false,
    }),
    { kind: 'none' },
  );

  const menuParams = {
    x: 12,
    y: 34,
    pageURL: 'https://app.example.test/page',
    linkURL: 'file:///etc/passwd',
    srcURL: 'https://app.example.test/img.png',
    mediaType: 'image',
    selectionText: '',
    isEditable: false,
    editFlags: {
      canUndo: false,
      canRedo: false,
      canCut: false,
      canCopy: true,
      canPaste: false,
      canSelectAll: true,
    },
  } as unknown as Electron.ContextMenuParams;

  pickedMenuId = 'link:openTab';
  const blockedIntent = await pageOps.handlePageContextMenu('alpha', 'person', fakeTab, menuParams);
  assert.equal(blockedIntent.kind, 'blocked');
  assert.equal(newTabs.length, 0, '非法链接绝不得派发 newTab');

  pickedMenuId = 'page:viewSource';
  const viewSourceIntent = await pageOps.handlePageContextMenu('alpha', 'person', fakeTab, menuParams);
  assert.deepEqual(viewSourceIntent, { kind: 'openTab', url: 'view-source:https://app.example.test/page' });
  assert.deepEqual(newTabs, [{ envId: 'alpha', url: 'view-source:https://app.example.test/page', space: 'person' }]);

  pickedMenuId = 'link:copy';
  await pageOps.handlePageContextMenu('alpha', 'person', fakeTab, menuParams);
  assert.deepEqual(clipboardWrites, ['file:///etc/passwd']);

  pickedMenuId = 'devtools:inspect';
  await pageOps.handlePageContextMenu('alpha', 'person', fakeTab, menuParams);
  assert.deepEqual(inspectCalls, [{ envId: 'alpha', space: 'person', x: 12, y: 34 }]);

  assert.ok(changeCount > 0);
  assert.ok(events.some((e) => e.type === 'browser.blocked'));
});

test('EnvViewCoordinator + PreviewCaptureQueue：空请求零抓图、隐藏态 WINDOW_HIDDEN、可见态按 F03 expectedKey 精确抓图', async () => {
  const surfaceStates: WindowSurfaceState[] = [];
  let visible = true;
  let minimized = false;
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => visible && !minimized,
    getBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    getContentSize: () => [1280, 800] as [number, number],
    getOpacity: () => 1,
    hide(this: EventEmitter) {
      visible = false;
      this.emit('hide');
    },
    show(this: EventEmitter) {
      visible = true;
      this.emit('show');
    },
    showInactive(this: EventEmitter) {
      visible = true;
      this.emit('show');
    },
    focus() {},
    blur() {},
    contentView: { children: [] as WebContentsView[], addChildView() {}, removeChildView() {} },
  });

  const layers = new WindowLayerManager(win as unknown as BrowserWindow);
  const bgHost: BackgroundHostLike = { attach() {}, setSize() {}, detach() {}, has: () => false, destroy() {} };

  const personWc = makeFakeWebContents('https://app.test/person');
  const agentWc = makeFakeWebContents('https://app.test/agent');
  const personTab = {
    id: 'p1',
    space: 'person' as SpaceId,
    state: {
      id: 'p1',
      space: 'person' as SpaceId,
      title: 'Person',
      url: 'https://app.test/person',
      loading: false,
      audible: false,
      muted: false,
      documentVersion: 1,
      createdAt: '2026-12-25T00:00:00.000Z',
    },
    webContents: personWc.wc as unknown as WebContents,
  };
  const agentTab = {
    id: 'a1',
    space: 'agent' as SpaceId,
    state: {
      id: 'a1',
      space: 'agent' as SpaceId,
      title: 'Agent',
      url: 'https://app.test/agent',
      loading: false,
      audible: false,
      muted: false,
      documentVersion: 2,
      createdAt: '2026-12-25T00:00:00.000Z',
    },
    webContents: agentWc.wc as unknown as WebContents,
  };

  const makeSpaceMgr = (tab: typeof personTab) => ({
    activeId: tab.id,
    list: () => [{ ...tab.state, active: true }],
    peekTab: (ref: TabRef) => (ref === tab.id ? tab : undefined),
    peekActive: () => tab,
    peekController: () => undefined,
    activeState: () => ({ ...tab.state, active: true }),
    setViewport: () => {},
    attach: () => {},
    detach: () => {},
    setViewVisible: () => {},
  });

  const spacesMap = new Map<
    string,
    { person: ReturnType<typeof makeSpaceMgr>; agent: ReturnType<typeof makeSpaceMgr>; active: SpaceId }
  >([['alpha', { person: makeSpaceMgr(personTab), agent: makeSpaceMgr(agentTab), active: 'person' }]]);

  const coordinator = new EnvViewCoordinator({
    window: win as unknown as BrowserWindow,
    layers,
    backgroundHost: bgHost,
    store: {
      domainPref: () => undefined,
      setDomainPref: () => ({ envId: '', origin: '', zoomFactor: 1, updatedAt: '' }),
      record: (event) => event,
      recordUrlHistory: () => {},
    },
    sessions: {
      attachTabTelemetry: () => {},
      detachTabTelemetry: () => {},
      lastActivityAt: () => 0,
      inFlightCount: () => 0,
      lastNavigationError: () => null,
      telemetryWriteStats: { writes: 0, ms: 0 },
    },
    getLifecycle: () => ({
      spacesFor: (id) => spacesMap.get(id) as unknown as EnvironmentSpaces | undefined,
      allSpacesEntries: () => [...spacesMap.entries()] as unknown as Array<[string, EnvironmentSpaces]>,
      spaceManager: (id, space) => {
        const entry = spacesMap.get(id);
        return entry ? (entry[space ?? entry.active] as unknown as TabManager) : undefined;
      },
      activeSpaceOf: (id) => spacesMap.get(id)?.active ?? 'person',
      touch: () => {},
      rememberRunning: () => {},
      rememberTabs: () => {},
      onSpaceEmpty: () => {},
      maxRunning: 8,
      isTabThrottlingEnabled: () => true,
    }),
    getLeases: () =>
      ({
        syncShield: () => {},
        detachShieldOnly: () => {},
        repositionShield: () => {},
        setShieldVisible: () => {},
        isAgentControlling: () => false,
        canHumanNavigate: () => true,
        assertHumanAgentWritable: () => {},
        showVisualAction: () => {},
        touchAgentSession: () => {},
        rawLease: () => undefined,
        shieldAttached: () => false,
      }) as never,
    onChange: () => {},
    onSurfaceStateChange: (state) => surfaceStates.push(state),
    emitBusEvent: () => {},
  });

  // 1. 空请求与未传请求严格 0 次 capturePage（绝不回退抓全部运行环境）
  assert.deepEqual(await coordinator.captureThumbnails([]), []);
  assert.deepEqual(await coordinator.captureThumbnails([], { mode: 'auto-poll' }), []);
  assert.deepEqual(await coordinator.captureThumbnails(undefined), []);
  assert.equal(personWc.getCaptureCalls(), 0);
  assert.equal(agentWc.getCaptureCalls(), 0);

  // 2. 隐藏态（hide）返回 WINDOW_HIDDEN 且 capturePage === 0
  win.hide();
  assert.equal(coordinator.windowSurfaceState().surfaceVisible, false);
  const hiddenRes = await coordinator.captureThumbnails([
    { envId: 'alpha', purpose: 'agent-task', expectedSpace: 'agent', expectedKey: { tabId: 'a1', documentVersion: 2 } },
  ]);
  assert.equal(hiddenRes[0]?.skippedReason, 'WINDOW_HIDDEN');
  assert.equal(hiddenRes[0]?.error, 'WINDOW_HIDDEN');
  assert.equal(agentWc.getCaptureCalls(), 0);

  // 3. 最小化态（minimize）同样返回 WINDOW_HIDDEN 且 capturePage === 0
  win.show();
  minimized = true;
  win.emit('minimize');
  assert.equal(coordinator.windowSurfaceState().surfaceVisible, false);
  const minRes = await coordinator.captureThumbnails([{ envId: 'alpha', purpose: 'workspace-current' }]);
  assert.equal(minRes[0]?.skippedReason, 'WINDOW_HIDDEN');
  assert.equal(personWc.getCaptureCalls(), 0);

  // 4. 恢复可见态：按 F03 expectedKey 精确抓图（不匹配返回 TARGET_CHANGED，匹配成功抓图）
  minimized = false;
  win.emit('restore');
  assert.equal(coordinator.windowSurfaceState().surfaceVisible, true);
  assert.ok(surfaceStates.length >= 3);
  for (let i = 1; i < surfaceStates.length; i += 1) {
    assert.ok(surfaceStates[i]!.generation > surfaceStates[i - 1]!.generation, 'surfaceState generation 必须严格递增');
  }

  const [staleRes] = await coordinator.captureThumbnails([
    { envId: 'alpha', purpose: 'agent-task', expectedSpace: 'agent', expectedKey: { tabId: 'a1', documentVersion: 1 } },
  ]);
  assert.equal(staleRes?.error, 'TARGET_CHANGED');
  assert.equal(agentWc.getCaptureCalls(), 0);

  const [okRes] = await coordinator.captureThumbnails([
    { envId: 'alpha', purpose: 'agent-task', expectedSpace: 'agent', expectedKey: { tabId: 'a1', documentVersion: 2 } },
  ]);
  assert.equal(okRes?.space, 'agent');
  assert.equal(okRes?.tabId, 'a1');
  assert.equal(okRes?.documentVersion, 2);
  assert.equal(okRes?.dataUrl, 'data:image/png;base64,https://app.test/agent');
  assert.equal(agentWc.getCaptureCalls(), 1);
  assert.equal(personWc.getCaptureCalls(), 0);

  // 5. auto-poll 同步可见集：滚出视口的排队任务立即被撤销为 SUPERSEDED；空 auto-poll 同样撤销
  let releaseBlocker!: () => void;
  const blocker = new Promise<void>((resolve) => {
    releaseBlocker = resolve;
  });
  const extraIds = ['e1', 'e2', 'e3', 'e4', 'e5'] as const;
  const extraCaptures = new Map<string, number>();
  for (const eid of extraIds) {
    extraCaptures.set(eid, 0);
    const wc = Object.assign(makeFakeWebContents(`https://app.test/${eid}`).wc, {
      capturePage: async () => {
        extraCaptures.set(eid, (extraCaptures.get(eid) ?? 0) + 1);
        await blocker;
        return new FakeNativeImage(`data:image/png;base64,${eid}`);
      },
    });
    const tab = {
      id: `t-${eid}`,
      space: 'person' as SpaceId,
      state: {
        id: `t-${eid}`,
        space: 'person' as SpaceId,
        title: eid,
        url: `https://app.test/${eid}`,
        loading: false,
        audible: false,
        muted: false,
        documentVersion: 1,
        createdAt: '2026-12-25T00:00:00.000Z',
      },
      webContents: wc as unknown as WebContents,
    };
    const otherTab = {
      ...tab,
      id: `a-${eid}`,
      space: 'agent' as SpaceId,
      state: { ...tab.state, id: `a-${eid}`, space: 'agent' as SpaceId },
    };
    spacesMap.set(eid, { person: makeSpaceMgr(tab), agent: makeSpaceMgr(otherTab), active: 'person' });
  }

  const firstPoll = coordinator.captureThumbnails([...extraIds], { mode: 'auto-poll' });
  // user-manual-refresh 不得清空/取消其他可见 auto-poll 排队任务
  const manualRefresh = coordinator.captureThumbnails(['alpha'], { mode: 'user-manual-refresh' });
  // 模拟 e4/e5 滚出视口，新一轮 auto-poll 仅请求 e1/e2/e3
  const secondPoll = coordinator.captureThumbnails(['e1', 'e2', 'e3'], { mode: 'auto-poll' });
  releaseBlocker();
  const [firstItems, manualItems, secondItems] = await Promise.all([firstPoll, manualRefresh, secondPoll]);
  assert.equal(firstItems.find((item) => item.envId === 'e4')?.skippedReason, 'SUPERSEDED');
  assert.equal(firstItems.find((item) => item.envId === 'e5')?.skippedReason, 'SUPERSEDED');
  assert.equal(extraCaptures.get('e4'), 0, '滚出视口的排队卡片不得再发起底层 capturePage');
  assert.equal(extraCaptures.get('e5'), 0);
  assert.equal(secondItems.filter((item) => Boolean(item.dataUrl)).length, 3);
  assert.ok(manualItems[0]?.skippedReason !== 'WINDOW_HIDDEN');

  coordinator.destroyAllDevTools();
});

test('Store.eventsPage：游标前向/后向分页无重叠无漏项、envId 过滤、latestEventCursor 与事件监听', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-w4-events-'));
  try {
    const store = new Store(dir);
    await store.load();

    assert.equal(store.latestEventCursor(), 0);
    assert.deepEqual(store.eventsPage({ limit: 2 }), { events: [], nextCursor: null, latestCursor: 0 });

    const observedCursors: number[] = [];
    store.setEventListener((cursor) => observedCursors.push(cursor));

    for (let i = 1; i <= 5; i += 1) {
      store.record(makeEvent('test.event', `msg-${i}`, 'system', i % 2 === 1 ? 'alpha' : 'beta'));
    }

    assert.equal(observedCursors.length, 5);
    assert.deepEqual(observedCursors, [1, 2, 3, 4, 5]);
    assert.equal(store.latestEventCursor(), 5);

    // 后向分页（从最新往旧翻）
    const p1 = store.eventsPage({ limit: 2 });
    assert.deepEqual(
      p1.events.map((e) => e.message),
      ['msg-4', 'msg-5'],
    );
    assert.equal(p1.nextCursor, 4);
    assert.equal(p1.latestCursor, 5);

    const p2 = store.eventsPage({ beforeId: p1.nextCursor!, limit: 2 });
    assert.deepEqual(
      p2.events.map((e) => e.message),
      ['msg-2', 'msg-3'],
    );
    assert.equal(p2.nextCursor, 2);

    const p3 = store.eventsPage({ beforeId: p2.nextCursor!, limit: 2 });
    assert.deepEqual(
      p3.events.map((e) => e.message),
      ['msg-1'],
    );
    assert.equal(p3.nextCursor, null);

    // 前向追平分页（afterId）
    const f1 = store.eventsPage({ afterId: 1, limit: 2 });
    assert.deepEqual(
      f1.events.map((e) => e.message),
      ['msg-2', 'msg-3'],
    );
    assert.equal(f1.nextCursor, 3);

    const f2 = store.eventsPage({ afterId: f1.nextCursor!, limit: 2 });
    assert.deepEqual(
      f2.events.map((e) => e.message),
      ['msg-4', 'msg-5'],
    );
    assert.equal(f2.nextCursor, null);

    // envId 过滤
    const alphaPage = store.eventsPage({ envId: 'alpha', limit: 2 });
    assert.deepEqual(
      alphaPage.events.map((e) => e.message),
      ['msg-3', 'msg-5'],
    );
    assert.equal(alphaPage.nextCursor, 3);
    assert.equal(alphaPage.latestCursor, 5);

    const alphaOlder = store.eventsPage({ envId: 'alpha', beforeId: alphaPage.nextCursor!, limit: 2 });
    assert.deepEqual(
      alphaOlder.events.map((e) => e.message),
      ['msg-1'],
    );
    assert.equal(alphaOlder.nextCursor, null);

    store.setEventListener(undefined);
    store.record(makeEvent('test.event', 'msg-6', 'system', 'alpha'));
    assert.equal(observedCursors.length, 5);
    assert.equal(store.latestEventCursor(), 6);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
