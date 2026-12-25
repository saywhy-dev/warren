import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserWindow, WebContentsView } from 'electron';
import { createEnvironmentConfig, toEnvironment } from '../src/main/domain/environment.ts';
import { LeaseCoordinator, type ShieldLike } from '../src/main/env/lease-coordinator.ts';
import type { EnvironmentSpaces } from '../src/main/env/lifecycle.ts';
import {
  isSamePageKey,
  matchesExpectedPageKey,
  resolvePreviewTarget,
  resolveWorkspaceView,
  type TargetEnvSnapshot,
} from '../src/main/env/target-resolver.ts';
import { EnvViewCoordinator } from '../src/main/env/view-coordinator.ts';
import type { Tab, TabListItem, TabManager } from '../src/main/tabs.ts';
import type { BackgroundHostLike } from '../src/main/ui/background-host.ts';
import { WindowLayerManager } from '../src/main/ui/layer-manager.ts';
import type {
  AxNode,
  EnvironmentConfig,
  EnvironmentSpace,
  SpaceId,
  TabRef,
  TabState,
  ViewportRect,
} from '../src/shared/types.ts';

function makeTab(id: string, space: SpaceId, overrides: Partial<TabState> = {}): TabState {
  return {
    id,
    space,
    title: `${space}-${id}`,
    url: `https://example.test/${space}/${id}`,
    loading: false,
    audible: false,
    muted: false,
    documentVersion: 1,
    createdAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

function makeSpaces(
  personTabs: TabState[],
  agentTabs: TabState[],
  personActive?: string,
  agentActive?: string,
): EnvironmentSpace[] {
  return [
    {
      id: 'person',
      label: '我的空间',
      owner: 'human',
      tabs: personTabs,
      activeTabId: personActive ?? personTabs[0]?.id,
    },
    {
      id: 'agent',
      label: 'Agent 空间',
      owner: 'none',
      tabs: agentTabs,
      activeTabId: agentActive ?? agentTabs[0]?.id,
    },
  ];
}

test('target-resolver：覆盖 §4.1 全部 5 类工作台场景与空 Agent 不回退 Person', () => {
  const p1 = makeTab('p1', 'person', { url: 'https://app.test/person', title: '我的页面', documentVersion: 3 });
  const a1 = makeTab('a1', 'agent', { url: 'https://app.test/agent', title: 'Agent 页面', documentVersion: 7 });

  // 1. 单面 · 我在前
  const singlePersonEnv: TargetEnvSnapshot = {
    envId: 'env-1',
    runId: 'run-1',
    status: 'running',
    activeSpaceId: 'person',
    spaces: makeSpaces([p1], [a1]),
  };
  const v1 = resolveWorkspaceView(singlePersonEnv, { layoutMode: 'single' });
  assert.equal(v1.visibleSlots.length, 1);
  assert.equal(v1.visibleSlots[0]?.spaceId, 'person');
  assert.equal(v1.toolbarTarget.status, 'present');
  assert.equal(v1.toolbarTarget.status === 'present' ? v1.toolbarTarget.key.spaceId : undefined, 'person');
  assert.equal(v1.inspectorTarget.status === 'present' ? v1.inspectorTarget.key.tabId : undefined, 'p1');
  assert.equal(v1.agentActiveTarget.status === 'present' ? v1.agentActiveTarget.key.tabId : undefined, 'a1');

  // 2. 单面 · Agent 在前
  const singleAgentEnv: TargetEnvSnapshot = { ...singlePersonEnv, activeSpaceId: 'agent' };
  const v2 = resolveWorkspaceView(singleAgentEnv, { layoutMode: 'single' });
  assert.equal(v2.visibleSlots[0]?.spaceId, 'agent');
  assert.equal(v2.toolbarTarget.status === 'present' ? v2.toolbarTarget.key.tabId : undefined, 'a1');
  assert.equal(v2.inspectorTarget.status === 'present' ? v2.inspectorTarget.key.tabId : undefined, 'a1');
  assert.equal(v2.agentActiveTarget.status === 'present' ? v2.agentActiveTarget.key.tabId : undefined, 'a1');

  // 3. 双面并排（Split）：默认检查器跟主栏 Person，移动 focusedSpace 不暗改绑定，显式 inspectorSpace 才切 Agent
  const v3Default = resolveWorkspaceView(singlePersonEnv, { layoutMode: 'split', focusedSpace: 'agent' });
  assert.deepEqual(
    v3Default.visibleSlots.map((slot) => `${slot.slot}:${slot.spaceId}`),
    ['primary:person', 'secondary:agent'],
  );
  assert.equal(
    v3Default.toolbarTarget.status === 'present' ? v3Default.toolbarTarget.key.spaceId : undefined,
    'person',
  );
  assert.equal(v3Default.focusedSpace, 'agent');
  assert.equal(
    v3Default.inspectorTarget.status === 'present' ? v3Default.inspectorTarget.key.spaceId : undefined,
    'person',
  );
  assert.equal(
    v3Default.agentActiveTarget.status === 'present' ? v3Default.agentActiveTarget.key.spaceId : undefined,
    'agent',
  );

  const v3Explicit = resolveWorkspaceView(singlePersonEnv, {
    layoutMode: 'split',
    focusedSpace: 'person',
    inspectorSpace: 'agent',
  });
  assert.equal(
    v3Explicit.inspectorTarget.status === 'present' ? v3Explicit.inspectorTarget.key.spaceId : undefined,
    'agent',
  );

  // 4. 人工接管 / 切换语义：agentActiveTarget 仍严格指向 Agent 空间
  const takeoverEnv: TargetEnvSnapshot = { ...singlePersonEnv, activeSpaceId: 'agent', owner: 'human' };
  const v4 = resolveWorkspaceView(takeoverEnv, { layoutMode: 'single' });
  assert.equal(v4.agentActiveTarget.status === 'present' ? v4.agentActiveTarget.key.spaceId : undefined, 'agent');

  // 5. 无标签 / 睡眠标签 / 休眠 / 启动中 / 停止 / 错误 / 未选环境：purpose='agent-task' 绝不回退 Person
  const noAgentEnv: TargetEnvSnapshot = { ...singlePersonEnv, spaces: makeSpaces([p1], []) };
  const noAgentPreview = resolvePreviewTarget(noAgentEnv, 'agent-task');
  assert.deepEqual(noAgentPreview, {
    status: 'absent',
    envId: 'env-1',
    spaceId: 'agent',
    reason: 'space-has-no-tab',
  });

  const sleepingAgentEnv: TargetEnvSnapshot = {
    ...singlePersonEnv,
    spaces: makeSpaces([p1], [makeTab('a-sleep', 'agent', { sleeping: true })]),
  };
  assert.deepEqual(resolvePreviewTarget(sleepingAgentEnv, 'agent-task'), {
    status: 'absent',
    envId: 'env-1',
    spaceId: 'agent',
    reason: 'tab-sleeping',
  });

  const destroyedAgentEnv: TargetEnvSnapshot = {
    ...singlePersonEnv,
    spaces: makeSpaces([p1], [a1], 'p1', 'missing-tab'),
  };
  assert.deepEqual(resolvePreviewTarget(destroyedAgentEnv, 'agent-task'), {
    status: 'absent',
    envId: 'env-1',
    spaceId: 'agent',
    reason: 'target-destroyed',
  });

  assert.deepEqual(resolvePreviewTarget({ ...singlePersonEnv, status: 'dormant' }, 'agent-task'), {
    status: 'absent',
    envId: 'env-1',
    spaceId: 'agent',
    reason: 'env-dormant',
  });
  assert.deepEqual(resolvePreviewTarget({ ...singlePersonEnv, status: 'starting' }, 'agent-task'), {
    status: 'absent',
    envId: 'env-1',
    spaceId: 'agent',
    reason: 'env-starting',
  });
  assert.deepEqual(resolvePreviewTarget({ ...singlePersonEnv, status: 'stopped' }, 'agent-task'), {
    status: 'absent',
    envId: 'env-1',
    spaceId: 'agent',
    reason: 'env-stopped',
  });
  assert.deepEqual(resolvePreviewTarget({ ...singlePersonEnv, status: 'error' }, 'agent-task'), {
    status: 'absent',
    envId: 'env-1',
    spaceId: 'agent',
    reason: 'env-error',
  });
  assert.deepEqual(resolvePreviewTarget(undefined, 'agent-task'), {
    status: 'absent',
    spaceId: 'agent',
    reason: 'no-env-selected',
  });

  // PageKey 换代判定
  const keyA = { envId: 'env-1', runId: 'run-1', spaceId: 'agent' as const, tabId: 'a1', documentVersion: 7 };
  assert.equal(isSamePageKey(keyA, { ...keyA }), true);
  assert.equal(isSamePageKey(keyA, { ...keyA, documentVersion: 8 }), false);
  assert.equal(isSamePageKey(keyA, { ...keyA, spaceId: 'person' }), false);
  assert.equal(isSamePageKey(keyA, { ...keyA, tabId: 'a2' }), false);
  assert.equal(isSamePageKey(keyA, { ...keyA, runId: 'run-2' }), false);
  assert.equal(matchesExpectedPageKey(keyA, { envId: 'env-1', spaceId: 'agent', documentVersion: 7 }), true);
  assert.equal(matchesExpectedPageKey(keyA, { documentVersion: 6 }), false);
});

class FakeNativeImage {
  dataUrl: string;
  constructor(dataUrl: string) {
    this.dataUrl = dataUrl;
  }
  isEmpty(): boolean {
    return false;
  }
  getSize(): { width: number; height: number } {
    return { width: 320, height: 200 };
  }
  resize(): FakeNativeImage {
    return this;
  }
  toDataURL(): string {
    return this.dataUrl;
  }
}

class FakeWebContents extends EventEmitter {
  destroyed = false;
  url: string;
  title: string;
  captureCalls = 0;
  captureHook?: () => Promise<FakeNativeImage>;
  constructor(url: string, title: string) {
    super();
    this.url = url;
    this.title = title;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  getURL(): string {
    return this.url;
  }
  getTitle(): string {
    return this.title;
  }
  focus(): void {}
  capturePage(): Promise<FakeNativeImage> {
    this.captureCalls += 1;
    if (this.captureHook) return this.captureHook();
    return Promise.resolve(new FakeNativeImage(`data:image/png;base64,${encodeURIComponent(this.url)}`));
  }
}

class FakeController {
  webContents: FakeWebContents;
  snapshotHook?: () => Promise<AxNode[]>;
  constructor(wc: FakeWebContents) {
    this.webContents = wc;
  }
  currentUrl(): string {
    return this.webContents.url;
  }
  async title(): Promise<string> {
    return this.webContents.title;
  }
  async snapshot(): Promise<AxNode[]> {
    if (this.snapshotHook) return this.snapshotHook();
    return [{ role: 'heading', name: this.webContents.title }];
  }
  async setViewportPreset(): Promise<void> {}
  async emulateFocus(): Promise<void> {}
  async clearEmulatedFocus(): Promise<void> {}
}

class FakeTabManager {
  envId: string;
  space: SpaceId;
  activeId?: string;
  showing = false;
  viewVisible = true;
  attachedBelow = false;
  reloadCalls: Array<{ ref: TabRef; expectedDocumentVersion?: number }> = [];
  tabs: Array<{ id: string; state: TabState; webContents: FakeWebContents; controller: FakeController; view: object }> =
    [];

  constructor(envId: string, space: SpaceId, initial: TabState[]) {
    this.envId = envId;
    this.space = space;
    for (const st of initial) {
      const wc = new FakeWebContents(st.url, st.title);
      this.tabs.push({ id: st.id, state: { ...st }, webContents: wc, controller: new FakeController(wc), view: {} });
    }
    this.activeId = initial[0]?.id;
  }

  get size(): number {
    return this.tabs.length;
  }
  list(): TabListItem[] {
    return this.tabs.map((t) => ({ ...t.state, active: t.id === this.activeId }));
  }
  resolveRef(ref: TabRef): string | undefined {
    if (typeof ref === 'number') return this.tabs[ref - 1]?.id;
    return this.tabs.find((t) => t.id === ref)?.id;
  }
  peekTab(ref: TabRef): Tab | undefined {
    const id = this.resolveRef(ref);
    const found = this.tabs.find((t) => t.id === id);
    if (!found || found.state.sleeping) return undefined;
    return found as unknown as Tab;
  }
  peekActive(): Tab | undefined {
    return this.activeId ? this.peekTab(this.activeId) : undefined;
  }
  peekController(): FakeController | undefined {
    return this.tabs.find((t) => t.id === this.activeId)?.controller;
  }
  controller(): FakeController | undefined {
    return this.peekController();
  }
  controllerFor(ref?: TabRef): FakeController | undefined {
    const id = ref === undefined ? this.activeId : this.resolveRef(ref);
    return this.tabs.find((t) => t.id === id)?.controller;
  }
  reload(ref: TabRef, options?: { expectedDocumentVersion?: number }): TabListItem {
    this.reloadCalls.push({ ref, expectedDocumentVersion: options?.expectedDocumentVersion });
    const id = this.resolveRef(ref);
    const found = this.tabs.find((t) => t.id === id);
    if (!found) throw Object.assign(new Error(`tab not found: ${String(ref)}`), { code: 'TAB_NOT_FOUND' });
    const currentVersion = found.state.documentVersion ?? 1;
    if (options?.expectedDocumentVersion !== undefined && currentVersion !== options.expectedDocumentVersion) {
      throw Object.assign(new Error('TARGET_CHANGED: 页面已切换或刷新'), { code: 'TARGET_CHANGED' });
    }
    found.state = { ...found.state, documentVersion: currentVersion + 1, loading: true };
    return { ...found.state, active: found.id === this.activeId };
  }
  attach(): void {}
  detach(): void {}
  setViewport(): void {}
  setViewVisible(): void {}
}

function createCoordinatorHarness() {
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    getContentSize: () => [1280, 800] as [number, number],
    getOpacity: () => 1,
    contentView: { children: [] as WebContentsView[], addChildView() {}, removeChildView() {} },
  }) as unknown as BrowserWindow;
  const layers = new WindowLayerManager(win);
  const bgHost: BackgroundHostLike = { attach() {}, setSize() {}, detach() {}, has: () => false, destroy() {} };
  const configs = new Map<string, EnvironmentConfig>();
  const spacesMap = new Map<string, { person: FakeTabManager; agent: FakeTabManager; active: SpaceId }>();
  let leases!: LeaseCoordinator;

  const coordinator = new EnvViewCoordinator({
    window: win,
    layers,
    backgroundHost: bgHost,
    store: {
      domainPref: () => undefined,
      setDomainPref: () => ({ envId: '', origin: '', zoomFactor: 1, updatedAt: '' }),
      record: (e) => e,
      recordUrlHistory: () => {},
    },
    sessions: {
      attachTabTelemetry() {},
      detachTabTelemetry() {},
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
      touch() {},
      rememberRunning() {},
      rememberTabs() {},
      onSpaceEmpty() {},
      maxRunning: 8,
      isTabThrottlingEnabled: () => true,
    }),
    getLeases: () => leases,
    onChange() {},
    emitBusEvent() {},
  });

  leases = new LeaseCoordinator({
    getEnvironment: (id) => {
      const cfg = configs.get(id);
      return cfg ? toEnvironment(cfg, { owner: 'none' }) : undefined;
    },
    getConfig: (id) => configs.get(id),
    getControlPolicy: () => 'ask',
    getSpaceManager: (id, space = 'agent') => spacesMap.get(id)?.[space] as unknown as TabManager | undefined,
    getSelectedId: () => undefined,
    getActiveSpace: (id) => spacesMap.get(id)?.active ?? 'person',
    getViewVisible: () => true,
    getPageBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    getViewportSize: () => ({ width: 800, height: 600 }),
    selectSpaceView() {},
    restoreDisplayedFocus() {},
    touch() {},
    recordEvent() {},
    onChange() {},
    emitBusEvent() {},
    createShield: () =>
      ({
        attached: false,
        setCallerLabel() {},
        setVisible() {},
        setBounds(_b: ViewportRect) {},
        destroy() {},
      }) as ShieldLike,
    attachAndRaiseShield() {},
    detachShield() {},
  });

  const addEnv = (id: string, personTabs: TabState[], agentTabs: TabState[], active: SpaceId = 'person') => {
    configs.set(id, createEnvironmentConfig({ id, storagePath: `/tmp/${id}`, createdBy: 'human' }));
    const entry = {
      person: new FakeTabManager(id, 'person', personTabs),
      agent: new FakeTabManager(id, 'agent', agentTabs),
      active,
    };
    spacesMap.set(id, entry);
    return entry;
  };

  return { coordinator, leases, addEnv };
}

test('EnvViewCoordinator：captureThumbnails agent-task 严格锁定 Agent 空间且换代返回 TARGET_CHANGED', async () => {
  const h = createCoordinatorHarness();
  const dual = h.addEnv(
    'dual',
    [makeTab('p1', 'person', { url: 'https://app.test/person', title: 'Person' })],
    [makeTab('a1', 'agent', { url: 'https://app.test/agent', title: 'Agent', documentVersion: 2 })],
    'person',
  );
  const emptyAgent = h.addEnv('empty-agent', [makeTab('p1', 'person')], [], 'person');
  const sleepAgent = h.addEnv(
    'sleep-agent',
    [makeTab('p1', 'person')],
    [makeTab('a-sleep', 'agent', { sleeping: true })],
    'person',
  );

  // 1) dual 当前显示 person，但 purpose='agent-task' 必须只抓 agent，不触碰 person
  const [dualThumb] = await h.coordinator.captureThumbnails([
    { envId: 'dual', purpose: 'agent-task', expectedSpace: 'agent' },
  ]);
  assert.equal(dualThumb?.space, 'agent');
  assert.equal(dualThumb?.tabId, 'a1');
  assert.equal(dualThumb?.documentVersion, 2);
  assert.equal(dualThumb?.title, 'Agent');
  assert.equal(dualThumb?.url, 'https://app.test/agent');
  assert.equal(dual.person.tabs[0]!.webContents.captureCalls, 0);
  assert.equal(dual.agent.tabs[0]!.webContents.captureCalls, 1);

  // 2) 空 Agent 与睡眠 Agent 必须返回 absent 原因且无 dataUrl、不抓 Person
  const [emptyThumb, sleepThumb] = await h.coordinator.captureThumbnails([
    { envId: 'empty-agent', purpose: 'agent-task', expectedSpace: 'agent' },
    { envId: 'sleep-agent', purpose: 'agent-task', expectedSpace: 'agent' },
  ]);
  assert.equal(emptyThumb?.dataUrl, undefined);
  assert.equal(emptyThumb?.targetAbsentReason, 'space-has-no-tab');
  assert.equal(emptyAgent.person.tabs[0]!.webContents.captureCalls, 0);
  assert.equal(sleepThumb?.dataUrl, undefined);
  assert.equal(sleepThumb?.targetAbsentReason, 'tab-sleeping');
  assert.equal(sleepAgent.person.tabs[0]!.webContents.captureCalls, 0);

  // 3) 抓图途中文档版本发生换代：丢弃图像并标 error='TARGET_CHANGED'
  dual.agent.tabs[0]!.webContents.captureHook = async () => {
    dual.agent.tabs[0]!.state = { ...dual.agent.tabs[0]!.state, documentVersion: 3 };
    return new FakeNativeImage('data:image/png;base64,OLD');
  };
  const [changedThumb] = await h.coordinator.captureThumbnails([
    { envId: 'dual', purpose: 'agent-task', expectedSpace: 'agent', expectedKey: { tabId: 'a1', documentVersion: 2 } },
  ]);
  assert.equal(changedThumb?.dataUrl, undefined);
  assert.equal(changedThumb?.error, 'TARGET_CHANGED');
});

test('EnvViewCoordinator：snapshotTarget 双校验与 reloadTab 不切激活标签', async () => {
  const h = createCoordinatorHarness();
  const env = h.addEnv(
    's1',
    [
      makeTab('p1', 'person', { url: 'https://app.test/p1', title: 'P1', documentVersion: 1 }),
      makeTab('p2', 'person', { url: 'https://app.test/p2', title: 'P2', documentVersion: 4 }),
    ],
    [makeTab('a1', 'agent', { url: 'https://app.test/a1', title: 'A1', documentVersion: 2 })],
    'person',
  );

  // 指定 tabId='p2' 采集快照（不偷换为当前激活的 p1）
  const snap = await h.coordinator.snapshotTarget('s1', 'person', {
    expectedKey: { envId: 's1', spaceId: 'person', tabId: 'p2', documentVersion: 4 },
    requestId: 'req-42',
  });
  assert.equal(snap.url, 'https://app.test/p2');
  assert.equal(snap.title, 'P2');
  assert.equal(snap.requestId, 'req-42');
  assert.deepEqual(snap.actualKey, { envId: 's1', spaceId: 'person', tabId: 'p2', documentVersion: 4 });
  assert.ok(snap.capturedAt);

  // 预期版本不匹配：抛 TARGET_CHANGED
  await assert.rejects(
    () =>
      h.coordinator.snapshotTarget('s1', 'person', {
        expectedKey: { envId: 's1', spaceId: 'person', tabId: 'p2', documentVersion: 3 },
      }),
    (err: unknown) => (err as { code?: string }).code === 'TARGET_CHANGED',
  );

  // 采集中途发生导航换代：抛 TARGET_CHANGED
  env.person.tabs[0]!.controller.snapshotHook = async () => {
    env.person.tabs[0]!.state = { ...env.person.tabs[0]!.state, documentVersion: 2 };
    return [{ role: 'text', name: 'stale' }];
  };
  await assert.rejects(
    () =>
      h.coordinator.snapshotTarget('s1', 'person', {
        expectedKey: { envId: 's1', spaceId: 'person', tabId: 'p1', documentVersion: 1 },
      }),
    (err: unknown) => (err as { code?: string }).code === 'TARGET_CHANGED',
  );

  // reloadTab 刷新后台标签 p2：不改变 activeId ('p1')，校验 expectedDocumentVersion
  const reloaded = await h.coordinator.reloadTab('s1', 'person', 'p2', { expectedDocumentVersion: 4 });
  assert.equal(env.person.activeId, 'p1');
  assert.equal(reloaded.id, 'p2');
  assert.equal(reloaded.documentVersion, 5);
  await assert.rejects(
    () => h.coordinator.reloadTab('s1', 'person', 'p2', { expectedDocumentVersion: 4 }),
    (err: unknown) => (err as { code?: string }).code === 'TARGET_CHANGED',
  );
  await assert.rejects(
    () => h.coordinator.reloadTab('s1', 'person', 'missing'),
    (err: unknown) => (err as { code?: string }).code === 'TAB_NOT_FOUND',
  );

  // Agent 持锁时 reloadTab('s1', 'agent', ...) 拒绝
  h.leases.acquire('s1', 'agent', 'Codex', 'agent');
  await assert.rejects(
    () => h.coordinator.reloadTab('s1', 'agent', 'a1'),
    (err: unknown) => (err as { code?: string }).code === 'ENV_BUSY',
  );
});
