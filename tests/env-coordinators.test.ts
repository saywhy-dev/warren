import test from 'node:test';
import assert from 'node:assert/strict';
import type { Session } from 'electron';
import { redactUrl } from '../src/main/browser/redact.ts';
import { createEnvironmentConfig, toEnvironment } from '../src/main/domain/environment.ts';
import { LeaseCoordinator, type ShieldLike, type TabManagerLike } from '../src/main/env/lease-coordinator.ts';
import { EnvLifecycle, type EnvironmentSpaces } from '../src/main/env/lifecycle.ts';
import type { RunningSnapshot, RememberedTab } from '../src/main/store.ts';
import { isCrossOriginSubframeUrl, type Tab, type TabManager } from '../src/main/tabs.ts';
import type {
  ControlPolicy,
  EnvironmentConfig,
  EventRecord,
  PluginBusEvent,
  PluginBusEventType,
  PluginEventFilter,
  PluginSurfaceDecl,
  PluginSurfaceKind,
  SpaceId,
  TabState,
} from '../src/shared/types.ts';

function makeTabState(id: string, space: SpaceId, url: string, over: Partial<TabState> = {}): TabState {
  return {
    id,
    space,
    title: id,
    url,
    loading: false,
    audible: false,
    muted: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function makeFakeShield(): ShieldLike & {
  label?: string;
  mode?: 'agent' | 'idle';
  dockAnchor?: 'bottom-center' | 'top-right-compact';
  session?: {
    phase: 'acting' | 'thinking';
    startedAt: number;
    lastActivityAt: number;
    lastAction?: string;
    actionCount: number;
    recentSteps?: Array<{ label: string; detail?: string; at: number; tone?: string }>;
  };
  actions: Array<{ kind: string; x: number; y: number }>;
  actionLabels: Array<string | undefined>;
  visible: boolean;
  showPill: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
  destroyed: boolean;
  onTakeover?: () => void;
  onFinish?: () => void;
  onOpenInspector?: () => void;
} {
  return {
    attached: false,
    visible: true,
    showPill: true,
    destroyed: false,
    actions: [],
    actionLabels: [],
    setCallerLabel(label?: string) {
      this.label = label;
    },
    setMode(mode: 'agent' | 'idle') {
      this.mode = mode;
    },
    setDockAnchor(anchor) {
      this.dockAnchor = anchor;
    },
    setSession(session) {
      this.session = {
        ...session,
        recentSteps: session.recentSteps ? [...session.recentSteps] : undefined,
      };
    },
    showAction(action: { kind: string; x: number; y: number; label?: string }) {
      this.actions.push({ kind: action.kind, x: action.x, y: action.y });
      this.actionLabels.push(action.label);
    },
    setVisible(visible: boolean) {
      this.visible = visible;
    },
    setShowControlPill(show: boolean) {
      this.showPill = show;
    },
    setBounds(bounds: { x: number; y: number; width: number; height: number }) {
      this.bounds = bounds;
    },
    destroy() {
      this.destroyed = true;
    },
  };
}

function makeFakeTabManager(
  space: SpaceId,
  options: { showing?: boolean; viewVisible?: boolean } = {},
): TabManagerLike & {
  tabs: TabState[];
  belowAttached: number;
  belowDetached: number;
  setViewVisible(visible: boolean): void;
  setActive(id: string): void;
  setTabs(tabs: TabState[]): void;
} {
  const state = {
    showing: options.showing ?? false,
    viewVisible: options.viewVisible ?? true,
    activeId: 't1' as string | undefined,
    tabs: [makeTabState('t1', space, 'https://example.test/')],
    belowAttached: 0,
    belowDetached: 0,
    attachedBelowNow: false,
  };
  return {
    get showing() {
      return state.showing;
    },
    get viewVisible() {
      return state.viewVisible;
    },
    get attachedBelow() {
      return state.attachedBelowNow;
    },
    setViewVisible(visible: boolean) {
      state.viewVisible = visible;
    },
    get activeId() {
      return state.activeId;
    },
    get tabs() {
      return state.tabs;
    },
    get belowAttached() {
      return state.belowAttached;
    },
    get belowDetached() {
      return state.belowDetached;
    },
    setActive(id: string) {
      state.activeId = id;
    },
    setTabs(tabs: TabState[]) {
      state.tabs = tabs;
    },
    attachBelow() {
      state.belowAttached += 1;
      state.attachedBelowNow = true;
      return true;
    },
    detachBelow() {
      state.belowDetached += 1;
      state.attachedBelowNow = false;
    },
    resolveRef(ref) {
      if (typeof ref === 'number') return state.tabs[ref - 1]?.id;
      return state.tabs.find((t) => t.id === ref)?.id;
    },
    controller() {
      return undefined;
    },
    active() {
      return undefined;
    },
  };
}

// ── LeaseCoordinator 单测 ─────────────────────────────────────────────────────

test('LeaseCoordinator：acquire / renew / release / takeover 完整流转与 bus 事件', () => {
  let now = 10_000;
  let selectedId: string | undefined = 'alpha';
  let activeSpace: SpaceId = 'agent';
  let policy: ControlPolicy = 'ask';
  const configs = new Map<string, EnvironmentConfig>([
    ['alpha', createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha', createdBy: 'human' })],
  ]);
  const spaceManagers = new Map<string, ReturnType<typeof makeFakeTabManager>>([
    ['alpha:person', makeFakeTabManager('person', { showing: false })],
    ['alpha:agent', makeFakeTabManager('agent', { showing: true })],
  ]);
  const busEvents: Array<{ type: PluginBusEventType; id: string; payload: Record<string, unknown> }> = [];
  const events: Array<{ type: string; actor: string }> = [];
  let shield: ReturnType<typeof makeFakeShield> | undefined;
  let raiseCount = 0;

  const coordinator = new LeaseCoordinator({
    getEnvironment: (id) => {
      const cfg = configs.get(id);
      if (!cfg) return undefined;
      const lease = coordinator.rawLease(id);
      return toEnvironment(cfg, {
        owner: lease && lease.expiresAt > now ? lease.owner : 'none',
        leaseId: lease?.leaseId,
        leaseExpiresAt: lease?.expiresAt,
      });
    },
    getConfig: (id) => configs.get(id),
    getControlPolicy: () => policy,
    getSpaceManager: (id, space = activeSpace) => spaceManagers.get(`${id}:${space}`),
    getSelectedId: () => selectedId,
    getActiveSpace: () => activeSpace,
    getViewVisible: () => true,
    getPageBounds: () => ({ x: 10, y: 20, width: 800, height: 600 }),
    getViewportSize: () => ({ width: 800, height: 600 }),
    selectSpaceView: (_id, space) => {
      activeSpace = space;
    },
    restoreDisplayedFocus: () => {},
    touch: () => {},
    recordEvent: (type, _message, actor) => {
      events.push({ type, actor });
    },
    onChange: () => {},
    emitBusEvent: (type, id, payload) => {
      busEvents.push({ type, id, payload });
    },
    createShield: (_id, onTakeover) => {
      shield = makeFakeShield();
      shield.onTakeover = onTakeover;
      return shield;
    },
    attachAndRaiseShield: (s, bounds) => {
      (s as { attached: boolean }).attached = true;
      s.setBounds(bounds);
      raiseCount += 1;
    },
    detachShield: (s) => {
      (s as { attached: boolean }).attached = false;
    },
    leaseTtlMs: () => 30_000,
    now: () => now,
  });

  // 人机协作 2.0：Agent Space 空闲时绝不挂载护盾，允许人工直接导航和写入
  const getShield = () => shield;
  coordinator.syncShield('alpha', { createIfMissing: true });
  assert.equal(getShield(), undefined);
  assert.equal(coordinator.canHumanNavigate('alpha', 'agent'), true);
  coordinator.assertHumanAgentWritable('alpha');

  // Person Space 不允许申请 lease
  assert.throws(() => coordinator.acquire('alpha', 'agent', 'cli', 'person'), { code: 'BAD_REQUEST' });

  // Agent 获取租约并发射 lease.changed，此时才按需创建并挂载护盾、锁定人工写入
  const first = coordinator.acquire('alpha', 'agent', 'cli', 'agent');
  assert.equal(first.owner, 'agent');
  assert.equal(coordinator.isAgentControlling('alpha'), true);
  assert.equal(coordinator.canHumanNavigate('alpha', 'agent'), false);
  assert.throws(() => coordinator.assertHumanAgentWritable('alpha'), { code: 'ENV_BUSY' });
  assert.equal(getShield()?.attached, true);
  assert.equal(getShield()?.label, 'cli');
  assert.ok(raiseCount >= 1);
  assert.equal(busEvents.at(-1)?.type, 'lease.changed');
  assert.deepEqual(busEvents.at(-1)?.payload, {
    owner: 'agent',
    space: 'agent',
    leaseId: first.leaseId,
    label: 'cli',
  });

  // 另一 agent 未出示匹配 leaseId 时拒绝抢占（防止多 Agent 共享同一 leaseId）
  now += 5_000;
  assert.throws(() => coordinator.acquire('alpha', 'agent', 'other-cli', 'agent'), { code: 'ENV_BUSY' });

  // 持有者出示匹配 leaseId 再 acquire = 续租，leaseId 不变且不重复发 acquired 事件
  const renewedSame = coordinator.acquire('alpha', 'agent', 'cli', 'agent', first.leaseId);
  assert.equal(renewedSame.leaseId, first.leaseId);
  assert.equal(renewedSame.expiresAt, 45_000);
  assert.equal(busEvents.length, 1);

  // 显式 renew 推迟到期时间
  now += 5_000;
  const renewed = coordinator.renew('alpha', first.leaseId);
  assert.equal(renewed.expiresAt, 50_000);

  // 不同 owner 在 ask 策略下被拒绝
  assert.throws(() => coordinator.acquire('alpha', 'human', 'ui', 'agent'), { code: 'ENV_BUSY' });

  // 人工 takeover 抢回控制权，撤除遮罩并发射 lease.changed
  const taken = coordinator.takeover('alpha', 'human', 'agent');
  assert.equal(taken.owner, 'human');
  assert.equal(coordinator.isAgentControlling('alpha'), false);
  coordinator.assertHumanAgentWritable('alpha');
  assert.equal(shield?.attached, false);
  assert.equal(busEvents.at(-1)?.payload.owner, 'human');
  assert.equal(busEvents.at(-1)?.payload.leaseId, taken.leaseId);

  // 旧 leaseId 在 assertWritable 与 release 上都准确报 user_takeover
  assert.throws(
    () => coordinator.assertWritable('alpha', first.leaseId, 'agent'),
    (error: Error & { code?: string; reason?: string }) =>
      error.code === 'CONTROL_REVOKED' && error.reason === 'user_takeover',
  );
  assert.throws(
    () => coordinator.release('alpha', first.leaseId, 'agent'),
    (error: Error & { code?: string; reason?: string }) =>
      error.code === 'CONTROL_REVOKED' && error.reason === 'user_takeover',
  );

  // auto 策略下 agent 可以从人手里自动接管
  policy = 'auto';
  const autoTaken = coordinator.acquire('alpha', 'agent', 'bot', 'agent');
  assert.equal(autoTaken.owner, 'agent');
  assert.equal(shield?.attached, true);
  assert.equal(
    events.some((e) => e.type === 'control.autoTakeover'),
    true,
  );

  // agent release 与 human release 都保持当前所在视图（不强行跳回 person space），且空闲态绝不重挂遮罩
  coordinator.release('alpha', autoTaken.leaseId, 'agent');
  assert.equal(busEvents.at(-1)?.payload.owner, 'none');
  assert.equal(busEvents.at(-1)?.payload.space, 'agent');
  assert.equal(activeSpace, 'agent');
  assert.equal(getShield()?.attached, false);
  assert.equal(coordinator.canHumanNavigate('alpha', 'agent'), true);

  const humanLease = coordinator.takeover('alpha', 'human', 'agent');
  assert.equal(getShield()?.attached, false);
  coordinator.release('alpha', humanLease.leaseId, 'human');
  assert.equal(activeSpace, 'agent');
  assert.equal(getShield()?.attached, false);
});

test('LeaseCoordinator：ensureOperable / assertInputOnScreen / assertActiveTab 护栏', () => {
  const selectedId = 'front';
  const frontTabs = makeFakeTabManager('person', { showing: true, viewVisible: true });
  const backTabs = makeFakeTabManager('agent', { showing: false, viewVisible: false });
  backTabs.setTabs([makeTabState('t1', 'agent', 'https://a.test'), makeTabState('t2', 'agent', 'https://b.test')]);
  let restoredFocus = 0;

  const coordinator = new LeaseCoordinator({
    getEnvironment: () => undefined,
    getConfig: () => undefined,
    getControlPolicy: () => 'ask',
    getSpaceManager: (id, space = 'person') => {
      if (id === 'front') return frontTabs;
      if (id === 'back' && space === 'agent') return backTabs;
      return undefined;
    },
    getSelectedId: () => selectedId,
    getActiveSpace: () => 'person',
    getViewVisible: () => true,
    getPageBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    getViewportSize: () => ({ width: 800, height: 600 }),
    selectSpaceView: () => {},
    restoreDisplayedFocus: () => {
      restoredFocus += 1;
    },
    touch: () => {},
    recordEvent: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    createShield: () => makeFakeShield(),
    attachAndRaiseShield: () => {},
    detachShield: () => {},
  });

  // 前台环境不需要 attachBelow
  assert.equal(coordinator.ensureOperable('front', 'person'), false);

  // 后台环境即使之前留着 viewVisible=false，也不应误拒 assertInputOnScreen
  coordinator.assertInputOnScreen('back', 'agent');

  // 后台环境可以临时挂到底层，并立刻把焦点还给前台
  assert.equal(coordinator.ensureOperable('back', 'agent'), true);
  assert.equal(backTabs.belowAttached, 1);
  assert.equal(restoredFocus, 1);
  coordinator.detachOperable('back', 'agent');
  assert.equal(backTabs.belowDetached, 1);

  // 前台被浮层让开时，拒绝输入与后台临时挂载
  frontTabs.setViewVisible(false);
  assert.throws(() => coordinator.assertInputOnScreen('front', 'person'), { code: 'ENV_NOT_VISIBLE' });
  assert.throws(() => coordinator.ensureOperable('back', 'agent'), { code: 'ENV_NOT_VISIBLE' });

  // 非激活标签禁止输入操作
  assert.throws(() => coordinator.assertActiveTab('back', 2, 'agent'), { code: 'TAB_NOT_VISIBLE' });
  coordinator.assertActiveTab('back', 1, 'agent');
});

test('LeaseCoordinator：启用永久隐藏宿主窗时消除浮层/插件页触发的 ENV_NOT_VISIBLE，且 withScreenshotContext 统一唤醒与回收', async () => {
  const frontTabs = makeFakeTabManager('agent', { showing: true, viewVisible: false });
  const backTabs = makeFakeTabManager('agent', { showing: false, viewVisible: false });
  let restoredFocus = 0;
  const renderFocusCalls: Array<{ id: string; space: SpaceId }> = [];

  const coordinator = new LeaseCoordinator({
    getEnvironment: () => undefined,
    getConfig: () => undefined,
    getControlPolicy: () => 'ask',
    getSpaceManager: (id) => {
      if (id === 'front') return frontTabs;
      if (id === 'back') return backTabs;
      return undefined;
    },
    getSelectedId: () => 'front',
    getActiveSpace: () => 'agent',
    getViewVisible: () => false,
    getPageBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    getViewportSize: () => ({ width: 800, height: 600 }),
    selectSpaceView: () => {},
    restoreDisplayedFocus: () => {
      restoredFocus += 1;
    },
    touch: () => {},
    recordEvent: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    createShield: () => makeFakeShield(),
    attachAndRaiseShield: () => {},
    detachShield: () => {},
    hasBackgroundHost: () => true,
    ensureRenderFocus: async (id, space) => {
      renderFocusCalls.push({ id, space });
    },
  });

  // 即使前台正开着设置页/插件全屏页（viewVisible=false），后台环境也直接挂入隐藏宿主窗，不报 ENV_NOT_VISIBLE 且不惊动主窗口焦点
  assert.equal(coordinator.ensureOperable('back', 'agent'), true);
  assert.equal(backTabs.belowAttached, 1);
  assert.equal(restoredFocus, 0);
  coordinator.assertInputOnScreen('back', 'agent');
  coordinator.detachOperable('back', 'agent');
  assert.equal(backTabs.belowDetached, 1);

  // 前台当前 Space 被浮层让开时，也可借挂到隐藏宿主窗完成输入与截图，并在结束后归还
  const shot = await coordinator.withScreenshotContext('front', 'agent', async () => {
    assert.equal(frontTabs.attachedBelow, true);
    coordinator.assertInputOnScreen('front', 'agent');
    return 'captured';
  });
  assert.equal(shot, 'captured');
  assert.equal(frontTabs.attachedBelow, false);
  assert.equal(frontTabs.belowAttached, 1);
  assert.equal(frontTabs.belowDetached, 1);
  assert.deepEqual(renderFocusCalls, [{ id: 'front', space: 'agent' }]);

  // 回调抛错也必须释放隐藏宿主窗借挂
  await assert.rejects(
    () =>
      coordinator.withScreenshotContext('back', 'agent', async () => {
        assert.equal(backTabs.attachedBelow, true);
        throw new Error('shot-fail');
      }),
    /shot-fail/,
  );
  assert.equal(backTabs.attachedBelow, false);
});

// ── EnvLifecycle 单测 ─────────────────────────────────────────────────────────

function makeFakeStore(configs: EnvironmentConfig[], snapshot: RunningSnapshot = { running: [], dormant: [] }) {
  const byId = new Map(configs.map((c) => [c.id, c]));
  const tabs = new Map<string, RememberedTab[]>();
  const events: EventRecord[] = [];
  let runningSnapshot = snapshot;

  return {
    events,
    get runningState() {
      return runningSnapshot;
    },
    create(input: {
      id: string;
      name?: string;
      proxy?: string;
      startUrl?: string;
      headed?: boolean;
      createdBy?: 'human' | 'agent';
    }) {
      const cfg = createEnvironmentConfig({ ...input, storagePath: `/tmp/warren-test-${input.id}` });
      byId.set(cfg.id, cfg);
      return toEnvironment(cfg);
    },
    remove(id: string) {
      byId.delete(id);
      tabs.delete(id);
    },
    update(id: string, patch: { name?: string }) {
      const prev = byId.get(id)!;
      const next = { ...prev, ...(patch.name ? { name: patch.name } : {}) };
      byId.set(id, next);
      return toEnvironment(next);
    },
    configFor(id: string) {
      return byId.get(id);
    },
    runningSnapshot() {
      return runningSnapshot;
    },
    saveRunning(next: RunningSnapshot) {
      runningSnapshot = next;
    },
    tabsFor(id: string) {
      return tabs.get(id) ?? [];
    },
    saveTabs(id: string, next: RememberedTab[]) {
      tabs.set(id, next);
    },
    record(event: EventRecord) {
      events.push(event);
      return event;
    },
  };
}

function makeLifecycleTabManager(
  space: SpaceId,
  onEmpty: () => void,
  options: { failCreateOnIndex?: () => number | undefined } = {},
) {
  let list: TabState[] = [];
  let activeId: string | undefined;
  let seq = 0;
  let createCount = 0;
  const editSeqs = new Map<string, number>();
  const destroyed = { value: false };
  const detached = { value: false };

  const tm = {
    get size() {
      return list.length;
    },
    get activeId() {
      return activeId;
    },
    get showing() {
      return !detached.value;
    },
    get attachedBelow() {
      return false;
    },
    get viewVisible() {
      return true;
    },
    get devToolsOpen() {
      return false;
    },
    list() {
      return list.map((item) => ({ ...item, active: item.id === activeId }));
    },
    create(opts: { url?: string; activate?: boolean } = {}) {
      createCount += 1;
      const failIdx = options.failCreateOnIndex?.();
      if (failIdx !== undefined && createCount === failIdx) {
        throw new Error(`boom creating tab #${createCount}`);
      }
      seq += 1;
      const id = `${space}-tab-${seq}`;
      const tabState = makeTabState(id, space, opts.url ?? 'warren://newtab');
      list.push(tabState);
      if (opts.activate ?? true) activeId = id;
      return {
        id,
        space,
        state: tabState,
        webContents: undefined,
      } as unknown as Tab;
    },
    editSeqOf(tabId: string) {
      return editSeqs.get(tabId) ?? 0;
    },
    markEdited(tabId: string) {
      const target = list.find((item) => item.id === tabId);
      if (!target) return false;
      target.editDirtiness = 'edited';
      editSeqs.set(tabId, (editSeqs.get(tabId) ?? 0) + 1);
      return true;
    },
    markEditUnknown(tabId: string) {
      const target = list.find((item) => item.id === tabId);
      if (!target) return false;
      if ((target.editDirtiness ?? 'clean') === 'clean') {
        target.editDirtiness = 'unknown';
        editSeqs.set(tabId, (editSeqs.get(tabId) ?? 0) + 1);
      }
      return true;
    },
    detach() {
      detached.value = true;
    },
    destroy() {
      destroyed.value = true;
      list = [];
      activeId = undefined;
    },
    triggerEmpty() {
      list = [];
      activeId = undefined;
      onEmpty();
    },
    setLoading(loading: boolean) {
      list = list.map((t) => ({ ...t, loading }));
    },
    destroyed,
  };
  return tm;
}

test('EnvLifecycle：start / LRU 回收 / hibernate / wake / sweepIdle / stop', async () => {
  let now = 100_000;
  let selectedId: string | undefined;
  const leased = new Set<string>();
  const configs = ['a', 'b', 'c'].map((id) =>
    createEnvironmentConfig({ id, storagePath: `/tmp/warren-test-${id}`, headed: false }),
  );
  const store = makeFakeStore(configs);
  const busEvents: PluginBusEvent[] = [];
  const clearedLeases: string[] = [];
  const detachedNet: string[] = [];
  const detachedTelemetry: string[] = [];
  const clearedTelemetry: string[] = [];
  const createdTabs = new Map<string, ReturnType<typeof makeLifecycleTabManager>>();
  let netBusyId: string | undefined;

  const droppedNet: string[] = [];
  const clearedStorage: string[] = [];
  const clearedSelected: string[] = [];
  const removedDirs: string[] = [];
  let lifecycle: EnvLifecycle;
  lifecycle = new EnvLifecycle({
    store,
    // 模拟非零启动耗时（10s prepare + 5s waitForInitialLoad = 15s），硬验证闲置计时从进入 ready 时刻起算
    prepareSession: async () => {
      now += 10_000;
      return { session: {} as Session, trustedCa: undefined };
    },
    prepareWakeSession: () => ({ session: {} as Session, trustedCa: undefined }),
    waitForInitialLoad: async () => {
      now += 5_000;
    },
    clearStorageData: async (id) => {
      clearedStorage.push(id);
    },
    dropNet: (id) => {
      droppedNet.push(id);
    },
    ensureDirectory: async () => {},
    removeDirectory: async (dir) => {
      removedDirs.push(dir);
    },
    wireDownloads: () => {},
    attachSessionTelemetry: () => {},
    detachNet: (id) => {
      detachedNet.push(id);
    },
    detachTelemetry: (id) => {
      detachedTelemetry.push(id);
    },
    clearTelemetry: (id) => {
      clearedTelemetry.push(id);
    },
    isNetBusy: (id) => netBusyId === id,
    createSpaceManager: (id, space) => {
      const tm = makeLifecycleTabManager(space, () => lifecycle.onSpaceEmpty(id, space));
      createdTabs.set(`${id}:${space}`, tm);
      return tm as unknown as TabManager;
    },
    newTabUrl: (id) => `warren://newtab/?env=${id}`,
    decorate: (env) => env,
    selectEnv: (id) => {
      selectedId = id;
    },
    clearSelectedIf: (id) => {
      clearedSelected.push(id);
      if (selectedId === id) selectedId = undefined;
    },
    getSelectedId: () => selectedId,
    hasLiveLease: (id) => leased.has(id),
    clearLeaseAndShield: (id) => {
      clearedLeases.push(id);
    },
    closeEnvDevTools: () => {},
    destroyAllDevTools: () => {},
    onChange: () => {},
    emitBusEvent: (type, environmentId, payload) => {
      busEvents.push({ type, environmentId, at: new Date(now).toISOString(), payload });
    },
    maxRunning: 2,
    idleMs: 60_000,
    now: () => now,
  });

  // 启动 a 和 b（不手补 touch）：a 被选中保护；b 启动耗时 15s，基准必须是 ready 时刻而非 start 入口
  await lifecycle.start('a');
  selectedId = 'a';
  now += 1_000;
  const bStartEntry = now;
  await lifecycle.start('b');
  assert.equal(lifecycle.lastActiveMonoMs('b'), bStartEntry + 15_000, '闲置基准必须是进入 ready 的时刻');

  // 精确卡在 ready + 59_999ms（距 start 入口已 74_999ms > 60s）仍不得误休眠
  now += 59_999;
  lifecycle.sweepIdle();
  assert.equal(lifecycle.isRunning('b'), true);
  assert.equal(lifecycle.isDormant('b'), false);

  // 精确到达 ready + 60_000ms 时由 sweepIdle 到点休眠（而非依赖 LRU）
  now += 1;
  lifecycle.sweepIdle();
  assert.equal(lifecycle.isRunning('b'), false);
  assert.equal(lifecycle.isDormant('b'), true);

  // 唤醒 b 后再启动第 3 个环境 c，触发 maxRunning=2 的 LRU 休眠 b
  assert.equal(lifecycle.wake('b'), true);
  now += 1_000;
  const cStartEntry = now;
  await lifecycle.start('c');
  assert.equal(lifecycle.lastActiveMonoMs('c'), cStartEntry + 15_000);
  assert.equal(lifecycle.isRunning('a'), true);
  assert.equal(lifecycle.isRunning('b'), false);
  assert.equal(lifecycle.isDormant('b'), true);
  assert.equal(lifecycle.isRunning('c'), true);
  assert.deepEqual(
    busEvents
      .filter((e) => e.type === 'env.status')
      .map((e) => `${e.environmentId}:${e.payload.status}:${e.payload.reason}`),
    [
      'a:running:start',
      'b:running:start',
      'b:dormant:闲置 60s',
      'b:running:wake',
      'b:dormant:LRU 并发上限 2',
      'c:running:start',
    ],
  );

  // 精确卡 c 在 ready + 59_999ms 不休眠
  now += 59_999;
  lifecycle.sweepIdle();
  assert.equal(lifecycle.isRunning('c'), true);

  // 精确到达 ready + 60_000ms，但 c 正在忙碌（netBusy）时绝不休眠
  now += 1;
  netBusyId = 'c';
  lifecycle.sweepIdle();
  assert.equal(lifecycle.isRunning('c'), true);
  assert.equal(lifecycle.isDormant('c'), false);

  // c 不再忙碌后，sweepIdle 将 c 休眠，而选中中的 a 保持运行
  netBusyId = undefined;
  lifecycle.sweepIdle();
  assert.equal(lifecycle.isRunning('c'), false);
  assert.equal(lifecycle.isDormant('c'), true);
  assert.equal(lifecycle.isRunning('a'), true);
  assert.equal(busEvents.at(-1)?.type, 'env.status');
  assert.equal(busEvents.at(-1)?.environmentId, 'c');
  assert.equal(busEvents.at(-1)?.payload.status, 'dormant');

  // wake(c) 同步恢复并还原标签快照
  assert.equal(lifecycle.wake('c'), true);
  assert.equal(lifecycle.isRunning('c'), true);
  assert.equal(lifecycle.isDormant('c'), false);
  assert.equal(createdTabs.get('c:person')?.list()[0]?.url, 'warren://newtab/?env=c');
  assert.equal(busEvents.at(-1)?.payload.status, 'running');
  assert.equal(busEvents.at(-1)?.payload.reason, 'wake');

  // restoreRunning 会跳过休眠中的环境、拉起已停止的环境
  lifecycle.stop('b');
  lifecycle.hibernate('c', 'manual');
  const restored = await lifecycle.restoreRunning(['b', 'c', 'missing']);
  assert.deepEqual(restored, ['b']);
  assert.equal(lifecycle.isDormant('c'), true);

  // stop 对休眠环境也会清掉 dormant 状态并发射 stopped
  lifecycle.stop('c');
  assert.equal(lifecycle.isDormant('c'), false);
  assert.equal(busEvents.at(-1)?.payload.status, 'stopped');
  assert.ok(clearedLeases.includes('c'));
  assert.ok(detachedNet.includes('c'));
  assert.ok(detachedTelemetry.includes('c'));
  assert.deepEqual(clearedTelemetry, [] as string[], 'stop 与 hibernate 必须保留遥测历史');

  // create / update / remove 也由 EnvLifecycle 协调
  const createdD = lifecycle.create({ id: 'd', name: 'Delta', createdBy: 'agent' });
  assert.equal(createdD.id, 'd');
  const updatedD = await lifecycle.update('d', { name: 'Delta-2' });
  assert.equal(updatedD.name, 'Delta-2');
  await lifecycle.remove('d');
  assert.ok(droppedNet.includes('d'));
  assert.ok(clearedTelemetry.includes('d'), '仅 remove(id) 清理遥测历史');
  assert.ok(clearedStorage.includes('d'));
  assert.ok(clearedSelected.includes('d'));
  assert.ok(removedDirs.includes('/tmp/warren-test-d'));

  lifecycle.shutdown();
  assert.equal(lifecycle.hasRunningEnvironments(), false);
});

test('redactBusUrl：脱敏 URL 密码与敏感 query 参数且保留普通参数', () => {
  assert.equal(redactUrl('warren://newtab/?env=alpha'), 'warren://newtab/?env=alpha');
  assert.equal(
    redactUrl('https://example.test/callback?token=sec-123&tab=1'),
    'https://example.test/callback?token=%5BREDACTED%5D&tab=1',
  );
  assert.equal(
    redactUrl('https://alice:topsecret@example.test/path'),
    'https://alice:%5BREDACTED%5D@example.test/path',
  );
  assert.equal(
    redactUrl('https://ghp_single_token@example.test/org/repo'),
    'https://%5BREDACTED%5D@example.test/org/repo',
  );
  assert.equal(redactUrl('not a url'), 'not a url');
});

test('EnvLifecycle：EnvironmentSpaces 与 shared/types 扩充导出正确', () => {
  const space: EnvironmentSpaces = {
    person: makeLifecycleTabManager('person', () => {}) as unknown as TabManager,
    agent: makeLifecycleTabManager('agent', () => {}) as unknown as TabManager,
    active: 'person',
  };
  assert.equal(space.active, 'person');

  const kinds: PluginSurfaceKind[] = [
    'railPage',
    'settingsSection',
    'envAction',
    'inspectorTab',
    'envBadge',
    'popover',
    'commandBarAction',
    'statusBadge',
  ];
  const surface: PluginSurfaceDecl = {
    kind: 'commandBarAction',
    id: 'quick-open',
    title: 'Quick Open',
    shortcut: 'Mod+K',
  };
  const filter: PluginEventFilter = {
    environmentId: 'alpha',
    types: ['nav.committed', 'lease.changed', 'tab.created', 'env.status', 'net.hit'],
  };
  assert.equal(kinds.length, 8);
  assert.equal(surface.shortcut, 'Mod+K');
  assert.equal(filter.types?.length, 5);
});

test('LeaseCoordinator：运行期调整租约时长与控制胶囊显隐', () => {
  const configs = new Map<string, EnvironmentConfig>([
    ['alpha', createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha', createdBy: 'human' })],
  ]);
  const spaceManagers = new Map<string, ReturnType<typeof makeFakeTabManager>>([
    ['alpha:person', makeFakeTabManager('person', { showing: false })],
    ['alpha:agent', makeFakeTabManager('agent', { showing: true })],
  ]);
  let shield: ReturnType<typeof makeFakeShield> | undefined;
  const now = 50_000;
  const coordinator = new LeaseCoordinator({
    getEnvironment: (id) => {
      const cfg = configs.get(id);
      return cfg ? toEnvironment(cfg, { owner: 'none' }) : undefined;
    },
    getConfig: (id) => configs.get(id),
    getControlPolicy: () => 'ask',
    getSpaceManager: (id, space = 'agent') => spaceManagers.get(`${id}:${space}`),
    getSelectedId: () => 'alpha',
    getActiveSpace: () => 'agent',
    getViewVisible: () => true,
    getPageBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    getViewportSize: () => ({ width: 800, height: 600 }),
    selectSpaceView: () => {},
    restoreDisplayedFocus: () => {},
    touch: () => {},
    recordEvent: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    createShield: () => {
      shield = makeFakeShield();
      return shield;
    },
    attachAndRaiseShield: (s) => {
      (s as { attached: boolean }).attached = true;
    },
    detachShield: (s) => {
      (s as { attached: boolean }).attached = false;
    },
    now: () => now,
  });

  // 人机协作 2.0：空闲态不建护盾也不播 AI 动作轨迹
  const getShield = () => shield;
  coordinator.syncShield('alpha', { createIfMissing: true });
  assert.equal(getShield(), undefined);
  coordinator.showVisualAction('alpha', { kind: 'click', x: 120, y: 80 });
  assert.equal(getShield(), undefined);

  coordinator.setLeaseTtlMs(120_000);
  const lease = coordinator.acquire('alpha', 'agent', 'Codex', 'agent');
  assert.equal(lease.expiresAt, now + 120_000);
  assert.equal(getShield()?.mode, 'agent');
  assert.equal(getShield()?.showPill, true);

  // AI 持锁且可见时，动作坐标准确推给遮罩层
  coordinator.showVisualAction('alpha', { kind: 'click', x: 160, y: 240, label: 'Submit' });
  assert.deepEqual(getShield()?.actions, [{ kind: 'click', x: 160, y: 240 }]);

  // 人工接管后立即切回 idle 并停止播报
  coordinator.takeover('alpha', 'human', 'agent');
  assert.equal(getShield()?.attached, false);
  assert.equal(getShield()?.mode, 'idle');
  coordinator.showVisualAction('alpha', { kind: 'click', x: 200, y: 300 });
  assert.equal(getShield()?.actions.length, 1);

  coordinator.setShowControlPill(false);
  assert.equal(getShield()?.showPill, false);
});

test('LeaseCoordinator：Agent 空间托管会话态（acting → thinking 常驻 → finish / takeover 退出）', () => {
  const configs = new Map<string, EnvironmentConfig>([
    ['alpha', createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha', createdBy: 'human' })],
  ]);
  const spaceManagers = new Map<string, ReturnType<typeof makeFakeTabManager>>([
    ['alpha:person', makeFakeTabManager('person', { showing: false })],
    ['alpha:agent', makeFakeTabManager('agent', { showing: true })],
  ]);
  let shield: ReturnType<typeof makeFakeShield> | undefined;
  let now = 100_000;
  const coordinator = new LeaseCoordinator({
    getEnvironment: (id) => {
      const cfg = configs.get(id);
      return cfg ? toEnvironment(cfg, { owner: 'none' }) : undefined;
    },
    getConfig: (id) => configs.get(id),
    getControlPolicy: () => 'ask',
    getSpaceManager: (id, space = 'agent') => spaceManagers.get(`${id}:${space}`),
    getSelectedId: () => 'alpha',
    getActiveSpace: () => 'agent',
    getViewVisible: () => true,
    getPageBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    getViewportSize: () => ({ width: 800, height: 600 }),
    selectSpaceView: () => {},
    restoreDisplayedFocus: () => {},
    touch: () => {},
    recordEvent: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    createShield: (_id, onTakeover, onFinish) => {
      shield = makeFakeShield();
      shield.onTakeover = onTakeover;
      shield.onFinish = onFinish;
      return shield;
    },
    attachAndRaiseShield: (s) => {
      (s as { attached: boolean }).attached = true;
    },
    detachShield: (s) => {
      (s as { attached: boolean }).attached = false;
    },
    leaseTtlMs: () => 30_000,
    now: () => now,
  });

  // 1. 首次 AI 写入自动进入 Agent 空间托管态（acting）并挂载护盾
  const first = coordinator.acquire('alpha', 'agent', 'Codex', 'agent');
  assert.equal(coordinator.isAgentOperating('alpha'), true);
  assert.equal(coordinator.agentSession('alpha')?.phase, 'acting');
  assert.equal(shield?.attached, true);
  assert.equal(shield?.session?.phase, 'acting');
  assert.equal(coordinator.canHumanNavigate('alpha', 'agent'), false);

  // 2. 单条 CLI 命令以 keepSession=true 释放瞬时写锁：底层锁已空，但托管态切入 thinking 且护盾常驻不闪灭
  now += 2_000;
  coordinator.release('alpha', first.leaseId, 'agent', { keepSession: true });
  assert.equal(coordinator.spaceOwner('alpha', 'agent'), 'none');
  assert.equal(coordinator.isAgentOperating('alpha'), true);
  assert.equal(coordinator.agentSession('alpha')?.phase, 'thinking');
  assert.equal(shield?.attached, true);
  assert.equal(shield?.session?.phase, 'thinking');
  assert.equal(coordinator.canHumanNavigate('alpha', 'agent'), false);

  // 3. 只读观测刷新活跃时间，且下一条 CLI 写命令无缝复用不会触发 ENV_BUSY
  now += 5_000;
  coordinator.touchAgentSession('alpha', 'snapshot');
  assert.equal(coordinator.agentSession('alpha')?.lastActivityAt, now);
  assert.equal(coordinator.agentSession('alpha')?.lastAction, 'snapshot');
  const second = coordinator.acquire('alpha', 'agent', 'Codex', 'agent');
  assert.equal(coordinator.agentSession('alpha')?.phase, 'acting');
  assert.equal(coordinator.agentSession('alpha')?.actionCount, 2);

  // 4. 底层租约自然超时也只平滑切入 thinking，护盾不闪灭
  now += 31_000;
  assert.equal(coordinator.pruneExpiredLeases(), 1);
  assert.equal(coordinator.isAgentOperating('alpha'), true);
  assert.equal(coordinator.agentSession('alpha')?.phase, 'thinking');
  assert.equal(shield?.attached, true);

  // 5. 显式调用 finishAgentSession（或护盾上的「结束」按钮）立即退出托管态并撤除护盾
  shield?.onFinish?.();
  assert.equal(coordinator.isAgentOperating('alpha'), false);
  assert.equal(coordinator.agentSession('alpha'), undefined);
  assert.equal(shield?.attached, false);
  assert.equal(coordinator.canHumanNavigate('alpha', 'agent'), true);

  // 6. 人工 takeover 同样清空托管态并保持原有 CONTROL_REVOKED 契约
  const third = coordinator.acquire('alpha', 'agent', 'Codex', 'agent');
  assert.equal(coordinator.isAgentOperating('alpha'), true);
  coordinator.takeover('alpha', 'human', 'agent');
  assert.equal(coordinator.agentSession('alpha'), undefined);
  assert.equal(shield?.attached, false);
  assert.throws(
    () => coordinator.assertWritable('alpha', third.leaseId, 'agent'),
    (error: Error & { code?: string; reason?: string }) =>
      error.code === 'CONTROL_REVOKED' && error.reason === 'user_takeover',
  );
  // 防止 unused warning
  assert.ok(second.leaseId);
});

test('LeaseCoordinator：在 Person Space 完成首条 AI 命令进入 thinking 后，切入 Agent Space 立即创建并挂载护盾', () => {
  const configs = new Map<string, EnvironmentConfig>([
    ['alpha', createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha', createdBy: 'human' })],
  ]);
  let activeSpace: SpaceId = 'person';
  let shield: ReturnType<typeof makeFakeShield> | undefined;
  const now = 200_000;
  const coordinator = new LeaseCoordinator({
    getEnvironment: (id) => {
      const cfg = configs.get(id);
      return cfg ? toEnvironment(cfg, { owner: 'none' }) : undefined;
    },
    getConfig: (id) => configs.get(id),
    getControlPolicy: () => 'ask',
    getSpaceManager: () => makeFakeTabManager('agent', { showing: true }),
    getSelectedId: () => 'alpha',
    getActiveSpace: () => activeSpace,
    getViewVisible: () => true,
    getPageBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    getViewportSize: () => ({ width: 800, height: 600 }),
    selectSpaceView: () => {},
    restoreDisplayedFocus: () => {},
    touch: () => {},
    recordEvent: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    createShield: (_id, onTakeover, onFinish) => {
      shield = makeFakeShield();
      shield.onTakeover = onTakeover;
      shield.onFinish = onFinish;
      return shield;
    },
    attachAndRaiseShield: (s) => {
      (s as { attached: boolean }).attached = true;
    },
    detachShield: (s) => {
      (s as { attached: boolean }).attached = false;
    },
    now: () => now,
  });

  const getShield = () => shield;
  // 用户停留在 Person Space 时，AI 执行完一条命令并进入 thinking：此时不建多余护盾进程
  const lease = coordinator.acquire('alpha', 'agent', 'Antigravity', 'agent');
  coordinator.release('alpha', lease.leaseId, 'agent', { keepSession: true });
  assert.equal(getShield(), undefined);
  assert.equal(coordinator.agentSession('alpha')?.phase, 'thinking');

  // 用户手动点击切到 Agent Space（selectSpace 触发 syncShield）：必须立即补建并挂载 thinking 态护盾
  activeSpace = 'agent';
  coordinator.syncShield('alpha');
  assert.ok(getShield(), '切入 thinking 态 Agent Space 时必须按需创建护盾');
  assert.equal(getShield()?.attached, true);
  assert.equal(getShield()?.mode, 'agent');
  assert.equal(getShield()?.session?.phase, 'thinking');
});

test('LeaseCoordinator：灵动岛避让锚点、recentSteps 脱敏/截断/保留/清空及打开检查器回调', () => {
  const configs = new Map<string, EnvironmentConfig>([
    ['alpha', createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha', createdBy: 'human' })],
  ]);
  let shield: ReturnType<typeof makeFakeShield> | undefined;
  let now = 300_000;
  const openedInspector: Array<{ id: string; tab: string }> = [];
  const coordinator = new LeaseCoordinator({
    getEnvironment: (id) => {
      const cfg = configs.get(id);
      return cfg ? toEnvironment(cfg, { owner: 'none' }) : undefined;
    },
    getConfig: (id) => configs.get(id),
    getControlPolicy: () => 'ask',
    getSpaceManager: () => makeFakeTabManager('agent', { showing: true }),
    getSelectedId: () => 'alpha',
    getActiveSpace: () => 'agent',
    getViewVisible: () => true,
    getPageBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    getViewportSize: () => ({ width: 800, height: 600 }),
    selectSpaceView: () => {},
    restoreDisplayedFocus: () => {},
    touch: () => {},
    recordEvent: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    createShield: (_id, onTakeover, onFinish, onOpenInspector) => {
      shield = makeFakeShield();
      shield.onTakeover = onTakeover;
      shield.onFinish = onFinish;
      shield.onOpenInspector = onOpenInspector;
      return shield;
    },
    onOpenInspector: (id, tab) => openedInspector.push({ id, tab }),
    attachAndRaiseShield: (s) => {
      (s as { attached: boolean }).attached = true;
    },
    detachShield: (s) => {
      (s as { attached: boolean }).attached = false;
    },
    now: () => now,
  });

  // 会话未激活时调用 recordAgentActivity 不应写入孤立步骤
  coordinator.recordAgentActivity('alpha', '孤立步骤');
  assert.equal(coordinator.recentSteps('alpha').length, 0);

  // 挂载前预设锚点应在护盾创建时自动同步；acquire 不重复把调用方名写入 lastAction / recentSteps
  coordinator.setShieldDockAnchor('top-right-compact');
  const lease = coordinator.acquire('alpha', 'agent', 'Claude', 'agent');
  assert.equal(shield?.dockAnchor, 'top-right-compact');
  assert.equal(coordinator.agentSession('alpha')?.label, 'Claude');
  assert.equal(coordinator.agentSession('alpha')?.lastAction, undefined);
  assert.equal(coordinator.recentSteps('alpha').length, 0);

  coordinator.setShieldDockAnchor('bottom-center');
  assert.equal(shield?.dockAnchor, 'bottom-center');

  // 敏感字段在 recordAgentActivity 和 showVisualAction 中均须脱敏（含单用户名 token），且仅保留最新 5 条
  now += 1_000;
  coordinator.recordAgentActivity('alpha', '打开登录页', {
    detail: 'https://tok_secret@example.com/auth?token=super-secret',
    tone: 'info',
  });
  assert.equal(coordinator.recentSteps('alpha')[0]?.detail, 'https://%5BREDACTED%5D@example.com/auth?token=[REDACTED]');
  now += 1_000;
  coordinator.showVisualAction('alpha', {
    kind: 'fill',
    x: 100,
    y: 120,
    label: 'fill("密码", "raw-secret-123")',
  });
  assert.equal(shield?.actionLabels.at(-1), 'fill("密码", "[REDACTED]")');

  // 同一托管会话内再次 acquire 续入执行态时，不应用调用方名覆盖 lastAction 或向 recentSteps 追加调用方名
  coordinator.release('alpha', lease.leaseId, 'agent', { keepSession: true });
  const lease2 = coordinator.acquire('alpha', 'agent', 'Claude', 'agent');
  assert.equal(coordinator.agentSession('alpha')?.lastAction, 'fill("密码", "[REDACTED]")');
  assert.equal(coordinator.recentSteps('alpha').length, 2);

  for (let i = 1; i <= 5; i += 1) {
    now += 500;
    coordinator.recordAgentActivity('alpha', `步骤 ${i}`, { tone: i === 5 ? 'success' : 'info' });
  }
  const steps = coordinator.recentSteps('alpha');
  assert.equal(steps.length, 5);
  assert.deepEqual(
    steps.map((s) => s.label),
    ['步骤 1', '步骤 2', '步骤 3', '步骤 4', '步骤 5'],
  );
  assert.equal(steps[4]?.tone, 'success');
  assert.equal(shield?.session?.recentSteps?.length, 5);

  // keepSession 释放瞬时锁进入 thinking 时保留最近步骤供用户展开查看
  coordinator.release('alpha', lease2.leaseId, 'agent', { keepSession: true });
  assert.equal(coordinator.recentSteps('alpha').length, 5);
  assert.equal(shield?.session?.recentSteps?.length, 5);

  // 触发打开检查器回调
  shield?.onOpenInspector?.();
  assert.deepEqual(openedInspector, [{ id: 'alpha', tab: 'events' }]);

  // 结束托管会话后清空最近步骤，且此后调用 recordAgentActivity 不写入孤立步骤
  coordinator.finishAgentSession('alpha', 'human');
  assert.equal(coordinator.recentSteps('alpha').length, 0);
  coordinator.recordAgentActivity('alpha', '结束后孤立步骤');
  assert.equal(coordinator.recentSteps('alpha').length, 0);

  // 重新托管并触发人工接管，同样清空最近步骤
  coordinator.acquire('alpha', 'agent', 'Claude', 'agent');
  coordinator.recordAgentActivity('alpha', 'click("提交")');
  assert.equal(coordinator.recentSteps('alpha').length, 1);
  coordinator.takeover('alpha', 'human', 'agent');
  assert.equal(coordinator.recentSteps('alpha').length, 0);
});

test('LeaseCoordinator：双面同屏模式下护盾固定覆盖右侧 Agent 槽位，且接管不强制切离双面视图', () => {
  const now = 20_000;
  const primaryRect = { x: 240, y: 120, width: 520, height: 700 };
  const secondaryRect = { x: 766, y: 120, width: 520, height: 700 };
  const configs = new Map<string, EnvironmentConfig>([
    ['alpha', createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha', createdBy: 'human' })],
  ]);
  const spaceManagers = new Map<string, ReturnType<typeof makeFakeTabManager>>([
    ['alpha:person', makeFakeTabManager('person', { showing: true })],
    ['alpha:agent', makeFakeTabManager('agent', { showing: true })],
  ]);
  let shield: ReturnType<typeof makeFakeShield> | undefined;
  let selectSpaceViewCalls = 0;

  const coordinator = new LeaseCoordinator({
    getEnvironment: (id) => {
      const cfg = configs.get(id);
      return cfg ? toEnvironment(cfg, { owner: 'none' }) : undefined;
    },
    getConfig: (id) => configs.get(id),
    getControlPolicy: () => 'ask',
    getSpaceManager: (id, space = 'agent') => spaceManagers.get(`${id}:${space}`),
    getSelectedId: () => 'alpha',
    getActiveSpace: () => 'person',
    getViewVisible: () => true,
    getPageBounds: () => primaryRect,
    isSpaceSplit: (id) => id === 'alpha',
    getShieldBounds: () => secondaryRect,
    getViewportSize: () => ({ width: 1046, height: 700 }),
    selectSpaceView: () => {
      selectSpaceViewCalls += 1;
    },
    restoreDisplayedFocus: () => {},
    touch: () => {},
    recordEvent: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    createShield: () => {
      shield = makeFakeShield();
      return shield;
    },
    attachAndRaiseShield: (s, bounds) => {
      (s as { attached: boolean }).attached = true;
      s.setBounds(bounds);
    },
    detachShield: (s) => {
      (s as { attached: boolean }).attached = false;
    },
    now: () => now,
  });

  // 即使 activeSpace 为 person，双面态下 Agent 持权仍须把护盾精确挂载在右侧 secondaryRect
  coordinator.acquire('alpha', 'agent', 'Codex', 'agent');
  assert.equal(shield?.attached, true);
  assert.deepEqual(shield?.bounds, secondaryRect);

  coordinator.showVisualAction('alpha', { kind: 'click', x: 120, y: 80, label: '点击提交' });
  assert.equal(shield?.actions.length, 1);

  // 接管时不得调用 selectSpaceView 拆散双面视图，并应立即摘除护盾
  coordinator.takeover('alpha', 'human', 'agent');
  assert.equal(shield?.attached, false);
  assert.equal(selectSpaceViewCalls, 0);
});

// ── W2 P0/P1/P2 生命周期竞态、快照保护、confirmToken 与跨源子帧单测 ─────

test('EnvLifecycle [P0 #48.1]：wake 与 start 恢复第 2 个标签抛错时绝不抹除 dormant 快照且 runtime 自洽', async () => {
  const store = makeFakeStore([createEnvironmentConfig({ id: 'snap', storagePath: '/tmp/snap', headed: false })]);
  let failOnSecondTab = false;
  const tabManagers = new Map<string, ReturnType<typeof makeLifecycleTabManager>>();
  let lifecycle!: EnvLifecycle;
  lifecycle = new EnvLifecycle({
    store,
    prepareSession: async () => ({ session: {} as Session, trustedCa: undefined }),
    prepareWakeSession: () => ({ session: {} as Session, trustedCa: undefined }),
    waitForInitialLoad: async () => {},
    clearStorageData: async () => {},
    dropNet: () => {},
    ensureDirectory: async () => {},
    removeDirectory: async () => {},
    wireDownloads: () => {},
    attachSessionTelemetry: () => {},
    detachNet: () => {},
    detachTelemetry: () => {},
    isNetBusy: () => false,
    createSpaceManager: (id, space) => {
      const tm = makeLifecycleTabManager(space, () => lifecycle.onSpaceEmpty(id, space), {
        failCreateOnIndex: () => (failOnSecondTab && space === 'person' ? 2 : undefined),
      });
      tabManagers.set(`${id}:${space}`, tm);
      return tm as unknown as TabManager;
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
    maxRunning: 2,
    idleMs: 0,
  });

  // 构造含 2 个标签的运行态并休眠为 dormant
  await lifecycle.start('snap');
  store.saveTabs('snap', [
    { space: 'person', url: 'https://one.test/', active: true },
    { space: 'person', url: 'https://two.test/', active: false },
  ]);
  const snapTabs = tabManagers.get('snap:person')!;
  snapTabs.destroy();
  snapTabs.create({ url: 'https://one.test/', activate: true });
  snapTabs.create({ url: 'https://two.test/', activate: false });
  assert.equal(lifecycle.hibernate('snap', 'manual'), true);
  assert.deepEqual(
    store.tabsFor('snap').map((t) => t.url),
    ['https://one.test/', 'https://two.test/'],
  );

  // ① wake(snap) 在建第 2 个标签时抛错：快照毫发无损，runtime 状态自洽为 failed + fallbackBase: dormant
  failOnSecondTab = true;
  assert.throws(() => lifecycle.wake('snap'), /boom creating tab #2/);
  assert.equal(lifecycle.isDormant('snap'), true);
  assert.equal(lifecycle.isRunning('snap'), false);
  const wakeFailedRuntime = lifecycle.runtimeOf('snap');
  assert.equal(wakeFailedRuntime.phase, 'failed');
  assert.equal(wakeFailedRuntime.fallbackBase, 'dormant');
  assert.equal(wakeFailedRuntime.failureStage, 'restore');
  assert.equal(wakeFailedRuntime.retryable, true);
  assert.equal(wakeFailedRuntime.runId, null);
  assert.deepEqual(
    store.tabsFor('snap').map((t) => t.url),
    ['https://one.test/', 'https://two.test/'],
    'wake 失败不得抹除 dormant 标签快照',
  );

  // 修复故障后再次 wake 完整恢复 2 个标签
  failOnSecondTab = false;
  assert.equal(lifecycle.wake('snap'), true);
  assert.deepEqual(
    tabManagers
      .get('snap:person')!
      .list()
      .map((t) => t.url),
    ['https://one.test/', 'https://two.test/'],
  );

  // ② 再次休眠，模拟 start(snap) 在建第 2 个标签时抛错：快照仍毫发无损
  assert.equal(lifecycle.hibernate('snap', 'manual'), true);
  failOnSecondTab = true;
  await assert.rejects(() => lifecycle.start('snap'), /boom creating tab #2/);
  assert.equal(lifecycle.isDormant('snap'), true);
  assert.equal(lifecycle.isRunning('snap'), false);
  assert.deepEqual(
    store.tabsFor('snap').map((t) => t.url),
    ['https://one.test/', 'https://two.test/'],
    'start 恢复 dormant 失败不得抹除标签快照',
  );

  // 修复故障后再次 start 完整恢复原 2 个标签
  failOnSecondTab = false;
  await lifecycle.start('snap');
  assert.equal(lifecycle.isRunning('snap'), true);
  assert.equal(lifecycle.isDormant('snap'), false);
  assert.deepEqual(
    tabManagers
      .get('snap:person')!
      .list()
      .map((t) => t.url),
    ['https://one.test/', 'https://two.test/'],
  );
  lifecycle.shutdown();
});

test('EnvLifecycle [P0 #48.2/#48.3]：stop/remove 打断在途 start、wake 互斥与 promoteToResident 失败清理', async () => {
  const configs = ['a', 'b', 'd', 'p'].map((id) =>
    createEnvironmentConfig({ id, storagePath: `/tmp/race-${id}`, headed: false }),
  );
  const store = makeFakeStore(configs);
  let selectedId: string | undefined;
  const order: string[] = [];
  const detachedNet: string[] = [];
  let releasePrepareB!: () => void;
  let prepareBStarted!: () => void;
  let blockPrepareB = false;
  let blockPrepareD = false;
  let releasePrepareD!: () => void;
  let prepareDStarted!: () => void;
  let stealSlotDuringLoadP = false;
  const createdManagers: Array<ReturnType<typeof makeLifecycleTabManager>> = [];
  let lifecycle!: EnvLifecycle;

  lifecycle = new EnvLifecycle({
    store,
    prepareSession: async (id) => {
      if (id === 'b' && blockPrepareB) {
        order.push('prepareB:start');
        prepareBStarted();
        await new Promise<void>((r) => {
          releasePrepareB = r;
        });
        order.push('prepareB:end');
      }
      if (id === 'd' && blockPrepareD) {
        prepareDStarted();
        await new Promise<void>((r) => {
          releasePrepareD = r;
        });
      }
      return { session: {} as Session, trustedCa: undefined };
    },
    prepareWakeSession: () => ({ session: {} as Session, trustedCa: undefined }),
    waitForInitialLoad: async () => {
      if (stealSlotDuringLoadP) {
        stealSlotDuringLoadP = false;
        const runId = lifecycle.capacity.activeRunIdOf('p');
        if (runId) lifecycle.capacity.releaseSlot('p', runId, 'stopped');
      }
    },
    clearStorageData: async (id) => {
      order.push(`clearStorage:${id}`);
    },
    dropNet: () => {},
    ensureDirectory: async () => {},
    removeDirectory: async (dir) => {
      order.push(`removeDir:${dir}`);
    },
    wireDownloads: () => {},
    attachSessionTelemetry: () => {},
    detachNet: (id) => {
      detachedNet.push(id);
    },
    detachTelemetry: () => {},
    isNetBusy: () => false,
    createSpaceManager: (id, space) => {
      const tm = makeLifecycleTabManager(space, () => lifecycle.onSpaceEmpty(id, space));
      createdManagers.push(tm);
      return tm as unknown as TabManager;
    },
    newTabUrl: (id) => `warren://newtab/?env=${id}`,
    decorate: (env) => env,
    selectEnv: (id) => {
      selectedId = id;
    },
    clearSelectedIf: (id) => {
      if (selectedId === id) selectedId = undefined;
    },
    getSelectedId: () => selectedId,
    hasLiveLease: () => false,
    clearLeaseAndShield: () => {},
    closeEnvDevTools: () => {},
    destroyAllDevTools: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    maxRunning: 1,
    idleMs: 0,
  });

  // ① 排队中的 start('b') 被 stop('b') 立即取消，紧随其后的新 start('b') 不会复用到旧 Promise
  await lifecycle.start('a');
  selectedId = 'a';
  const oldStartB = lifecycle.start('b');
  lifecycle.stop('b');
  lifecycle.stop('a');
  const newStartB = lifecycle.start('b');
  assert.notEqual(newStartB, oldStartB, 'stop 后新 start 必须创建独立新 Promise');
  await oldStartB;
  await newStartB;
  assert.equal(lifecycle.isRunning('b'), true, '旧等待者中止不得把新 start 落成 stopped');

  // ② prepareSession 异步阶段被 stop('b') 打断时显式 detachNet 防泄漏
  lifecycle.stop('b');
  detachedNet.length = 0;
  blockPrepareB = true;
  const bPrepareReady = new Promise<void>((r) => {
    prepareBStarted = r;
  });
  const inflightStopB = lifecycle.start('b');
  await bPrepareReady;
  lifecycle.stop('b');
  releasePrepareB();
  await inflightStopB;
  assert.ok(detachedNet.includes('b'), 'prepareSession 中止时必须执行 detachNet 防止泄漏');

  // ③ prepareSession 异步阶段被 remove('b') 打断：必须等 inflight 收敛后才 clearStorageData / removeDir
  order.length = 0;
  const bRemoveReady = new Promise<void>((r) => {
    prepareBStarted = r;
  });
  const inflightRemoveB = lifecycle.start('b');
  await bRemoveReady;
  const removeTask = lifecycle.remove('b');
  await Promise.resolve();
  assert.equal(order.includes('clearStorage:b'), false, 'inflight 未收敛前不得清理 storage');
  releasePrepareB();
  await Promise.all([removeTask, inflightRemoveB.catch(() => {})]);
  assert.ok(order.indexOf('prepareB:end') < order.indexOf('clearStorage:b'));
  assert.ok(order.indexOf('clearStorage:b') < order.indexOf('removeDir:/tmp/race-b'));

  // ④ dormant 环境 d 正在异步 start 中时调 wake('d') 必须返回 false，不并发重复 materialize
  await lifecycle.start('d');
  assert.equal(lifecycle.hibernate('d', 'manual'), true);
  blockPrepareD = true;
  const dPrepareReady = new Promise<void>((r) => {
    prepareDStarted = r;
  });
  const startDTask = lifecycle.start('d');
  await dPrepareReady;
  assert.equal(lifecycle.wake('d'), false, 'start 进行中 wake 必须互斥拒绝');
  releasePrepareD();
  await startDTask;
  assert.equal(lifecycle.isRunning('d'), true);
  lifecycle.stop('d');

  // ⑤ promoteToResident 返回 false 时必须立即销毁刚建出的视图，不留幽灵活体视图
  const beforeCount = createdManagers.length;
  stealSlotDuringLoadP = true;
  await lifecycle.start('p');
  assert.equal(lifecycle.isRunning('p'), false, 'promoteToResident 失败后不得留在 #spaces');
  assert.ok(createdManagers.length > beforeCount);
  assert.equal(createdManagers.at(-1)?.destroyed.value, true, '刚建出的视图必须立即销毁');
  lifecycle.shutdown();
});

test('EnvLifecycle [P1 #48.1/#48.4]：confirmToken 代际校验与 restoreRunning 优先级排序', async () => {
  const configs = ['other1', 'other2', 'pin1', 'sel1'].map((id) =>
    createEnvironmentConfig({ id, storagePath: `/tmp/tok-${id}`, headed: false }),
  );
  const store = makeFakeStore(configs);
  const startOrder: string[] = [];
  let selectedId: string | undefined;
  const tabManagers = new Map<string, ReturnType<typeof makeLifecycleTabManager>>();
  let lifecycle!: EnvLifecycle;
  lifecycle = new EnvLifecycle({
    store,
    prepareSession: async (id) => {
      startOrder.push(id);
      return { session: {} as Session, trustedCa: undefined };
    },
    prepareWakeSession: () => ({ session: {} as Session, trustedCa: undefined }),
    waitForInitialLoad: async () => {},
    clearStorageData: async () => {},
    dropNet: () => {},
    ensureDirectory: async () => {},
    removeDirectory: async () => {},
    wireDownloads: () => {},
    attachSessionTelemetry: () => {},
    detachNet: () => {},
    detachTelemetry: () => {},
    isNetBusy: () => false,
    createSpaceManager: (id, space) => {
      const tm = makeLifecycleTabManager(space, () => lifecycle.onSpaceEmpty(id, space));
      tabManagers.set(`${id}:${space}`, tm);
      return tm as unknown as TabManager;
    },
    newTabUrl: (id) => `warren://newtab/?env=${id}`,
    decorate: (env) => env,
    selectEnv: (id) => {
      selectedId = id;
    },
    clearSelectedIf: (id) => {
      if (selectedId === id) selectedId = undefined;
    },
    getSelectedId: () => selectedId,
    hasLiveLease: () => false,
    clearLeaseAndShield: () => {},
    closeEnvDevTools: () => {},
    destroyAllDevTools: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    maxRunning: 2,
    idleMs: 0,
    pinnedEnvIds: ['pin1'],
  });

  // ① restoreRunning 必须按 selected → pinned → others 顺序恢复，并在 maxRunning=2 时保住 sel1 与 pin1
  const restored = await lifecycle.restoreRunning(['other1', 'other2', 'pin1', 'sel1'], 'sel1');
  assert.deepEqual(startOrder.slice(0, 2), ['sel1', 'pin1']);
  assert.deepEqual(restored, ['sel1', 'pin1']);
  assert.equal(lifecycle.isRunning('sel1'), true);
  assert.equal(lifecycle.isRunning('pin1'), true);
  assert.equal(lifecycle.isRunning('other1'), false);
  assert.equal(lifecycle.isRunning('other2'), false);
  assert.equal(selectedId, 'sel1');

  // ② confirmToken 校验：弹窗期间继续编辑导致 editSeq 递增后，旧令牌必须被再次拦截
  selectedId = undefined;
  const pinTabs = tabManagers.get('pin1:person')!;
  pinTabs.markEdited(pinTabs.activeId!);
  const blocked1 = lifecycle.hibernateWithGuard('pin1', 'manual');
  assert.equal(blocked1.ok, false);
  assert.equal(blocked1.blockedReason, 'unsaved-edits');
  assert.equal(blocked1.dirtyTabCount, 1);
  assert.ok(blocked1.confirmToken && blocked1.confirmToken.startsWith('pin1:'));

  // 弹窗打开期间继续编辑，editSeq 递增
  pinTabs.markEdited(pinTabs.activeId!);
  const blocked2 = lifecycle.hibernateWithGuard('pin1', 'manual', {
    discardUnsaved: true,
    confirmToken: blocked1.confirmToken,
  });
  assert.equal(blocked2.ok, false);
  assert.equal(blocked2.blockedReason, 'unsaved-edits');
  assert.ok(blocked2.confirmToken && blocked2.confirmToken !== blocked1.confirmToken);

  // 传入最新 confirmToken 才成功休眠
  assert.deepEqual(
    lifecycle.hibernateWithGuard('pin1', 'manual', {
      discardUnsaved: true,
      confirmToken: blocked2.confirmToken,
    }),
    { ok: true },
  );
  assert.equal(lifecycle.isDormant('pin1'), true);

  // 不传 confirmToken 的纯后端/CLI 显式 discardUnsaved: true 保持兼容
  const selTabs = tabManagers.get('sel1:person')!;
  selTabs.markEdited(selTabs.activeId!);
  assert.deepEqual(lifecycle.hibernateWithGuard('sel1', 'manual', { discardUnsaved: true }), { ok: true });
  assert.equal(lifecycle.isDormant('sel1'), true);
  lifecycle.shutdown();
});

test('isCrossOriginSubframeUrl [P1 #48.2]：精确识别同源/继承源与跨源/opaque 子帧', () => {
  assert.equal(isCrossOriginSubframeUrl('https://app.test/a', 'https://app.test/frame'), false);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/a', 'about:blank'), false);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/a', 'about:srcdoc'), false);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/a', 'javascript:void(0)'), false);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/a', 'https://other.test/embed'), true);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/a', 'data:text/html,<input>'), true);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/a', 'http://app.test/frame'), true);
  assert.equal(isCrossOriginSubframeUrl('', 'https://other.test/embed'), true);
});
