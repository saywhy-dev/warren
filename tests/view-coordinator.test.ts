import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserWindow, WebContentsView } from 'electron';
import { createEnvironmentConfig, toEnvironment } from '../src/main/domain/environment.ts';
import { LeaseCoordinator, type ShieldLike } from '../src/main/env/lease-coordinator.ts';
import type { EnvironmentSpaces } from '../src/main/env/lifecycle.ts';
import { withTimeout } from '../src/main/browser/timeout.ts';
import { EnvViewCoordinator, SPLIT_PANE_HEADER_HEIGHT } from '../src/main/env/view-coordinator.ts';
import type { Tab, TabListItem, TabManager } from '../src/main/tabs.ts';
import type { BackgroundHostLike } from '../src/main/ui/background-host.ts';
import { WindowLayerManager } from '../src/main/ui/layer-manager.ts';
import { LAYER_SLOTS } from '../src/main/ui/layer-order.ts';
import type {
  DomainPref,
  EnvironmentConfig,
  SpaceId,
  SpaceLayoutMode,
  TabRef,
  TabState,
  ViewportPresetId,
  ViewportRect,
} from '../src/shared/types.ts';

class FakeWebContents extends EventEmitter {
  destroyed = false;
  focused = false;
  url: string;
  title: string;
  focusCount = 0;
  openDevToolsCalls: Array<{ mode?: string; activate?: boolean } | undefined> = [];
  inspectCalls: Array<{ x: number; y: number }> = [];
  closeDevToolsCount = 0;
  #zoomFactor = 1;
  closeCount = 0;
  #usesCustomHost = false;
  devToolsWebContents: FakeWebContents | null = null;
  captureHandler?: () => Promise<FakeNativeImage>;

  constructor(url = 'https://example.test/', title = 'Example') {
    super();
    this.url = url;
    this.title = title;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isFocused(): boolean {
    return this.focused;
  }

  getURL(): string {
    return this.url;
  }

  getTitle(): string {
    return this.title;
  }

  focus(): void {
    this.focusCount += 1;
    this.focused = true;
  }

  invalidate(): void {}

  setDevToolsWebContents(wc: FakeWebContents): void {
    this.#usesCustomHost = true;
    this.devToolsWebContents = wc;
  }

  isDevToolsOpened(): boolean {
    return this.#usesCustomHost ? false : Boolean(this.openDevToolsCalls.length > this.closeDevToolsCount);
  }

  openDevTools(opts?: { mode?: string; activate?: boolean }): void {
    this.openDevToolsCalls.push(opts);
    queueMicrotask(() => {
      if (!this.destroyed) this.emit('devtools-opened');
    });
  }

  closeDevTools(): void {
    this.closeDevToolsCount += 1;
    queueMicrotask(() => {
      this.#usesCustomHost = false;
      this.devToolsWebContents = null;
      this.emit('devtools-closed');
    });
  }

  getZoomFactor(): number {
    return this.#zoomFactor;
  }

  setZoomFactor(factor: number): void {
    this.#zoomFactor = factor;
  }

  inspectElement(x: number, y: number): void {
    this.inspectCalls.push({ x, y });
  }

  capturePage(): Promise<FakeNativeImage> {
    if (this.captureHandler) return this.captureHandler();
    return Promise.resolve(new FakeNativeImage({ width: 400, height: 300, dataUrl: 'data:image/png;base64,default' }));
  }

  close(): void {
    this.closeCount += 1;
    this.destroyed = true;
    this.emit('destroyed');
  }
}

class FakeNativeImage {
  width: number;
  height: number;
  empty: boolean;
  dataUrl: string;
  resizedTo?: number;

  constructor(opts: { width?: number; height?: number; empty?: boolean; dataUrl?: string } = {}) {
    this.width = opts.width ?? 400;
    this.height = opts.height ?? 300;
    this.empty = opts.empty ?? false;
    this.dataUrl = opts.dataUrl ?? 'data:image/png;base64,ok';
  }

  isEmpty(): boolean {
    return this.empty;
  }

  getSize(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  resize(opts: { width: number }): FakeNativeImage {
    const next = new FakeNativeImage({
      width: opts.width,
      height: Math.round((this.height * opts.width) / Math.max(1, this.width)),
      empty: this.empty,
      dataUrl: `${this.dataUrl}@w${opts.width}`,
    });
    next.resizedTo = opts.width;
    return next;
  }

  toDataURL(): string {
    return this.dataUrl;
  }
}

class FakeView {
  name: string;
  webContents: FakeWebContents;
  bounds?: ViewportRect;
  visible = false;
  borderRadius = 0;

  constructor(name: string, url?: string) {
    this.name = name;
    this.webContents = new FakeWebContents(url, name);
  }

  setBounds(bounds: ViewportRect): void {
    this.bounds = { ...bounds };
  }

  getBounds(): ViewportRect {
    return this.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  setBorderRadius(radius: number): void {
    this.borderRadius = radius;
  }

  setBackgroundColor(): void {}
}

class FakeController {
  webContents: FakeWebContents;
  presetCalls: Array<{ preset: ViewportPresetId; scale: number }> = [];
  emulateFocusCount = 0;
  clearEmulatedFocusCount = 0;

  constructor(wc: FakeWebContents) {
    this.webContents = wc;
  }

  async setViewportPreset(preset: ViewportPresetId, scale = 1): Promise<void> {
    this.presetCalls.push({ preset, scale });
  }

  async emulateFocus(): Promise<void> {
    this.emulateFocusCount += 1;
  }

  async clearEmulatedFocus(): Promise<void> {
    this.clearEmulatedFocusCount += 1;
  }

  async emulateViewport(): Promise<void> {}

  async clearEmulatedViewport(): Promise<void> {}
}

interface FakeTabRecord {
  id: string;
  space: SpaceId;
  view: FakeView;
  webContents: FakeWebContents;
  controller: FakeController;
  state: TabState;
}

class FakeSpaceTabManager {
  envId: string;
  space: SpaceId;
  layers: WindowLayerManager;
  tabs: FakeTabRecord[] = [];
  activeId?: string;
  showing = false;
  attachedSlot: 'page' | 'pageSecondary' = 'page';
  viewVisible = true;
  attachedBelow = false;
  lastViewport?: ViewportRect;
  viewportHistory: ViewportRect[] = [];
  attachCount = 0;
  detachCount = 0;
  onViewChanged?: () => void;

  constructor(
    envId: string,
    space: SpaceId,
    layers: WindowLayerManager,
    initialTabs: Array<{ id: string; url: string }>,
  ) {
    this.envId = envId;
    this.space = space;
    this.layers = layers;
    for (const item of initialTabs) {
      this.addTab(item.id, item.url);
    }
  }

  addTab(id: string, url: string, activate = this.tabs.length === 0): FakeTabRecord {
    const view = new FakeView(`${this.envId}:${this.space}:${id}`, url);
    const record: FakeTabRecord = {
      id,
      space: this.space,
      view,
      webContents: view.webContents,
      controller: new FakeController(view.webContents),
      state: {
        id,
        space: this.space,
        title: id,
        url,
        loading: false,
        audible: false,
        muted: false,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    };
    this.tabs.push(record);
    if (activate || !this.activeId) this.activeId = id;
    return record;
  }

  get size(): number {
    return this.tabs.length;
  }

  get devToolsOpen(): boolean {
    return false;
  }

  active(): Tab | undefined {
    return this.peekActive();
  }

  peekActive(): Tab | undefined {
    const found = this.tabs.find((t) => t.id === this.activeId);
    return found as unknown as Tab | undefined;
  }

  activeState(): TabState | undefined {
    return this.tabs.find((t) => t.id === this.activeId)?.state;
  }

  controller(): FakeController | undefined {
    return this.peekController();
  }

  peekController(): FakeController | undefined {
    return this.tabs.find((t) => t.id === this.activeId)?.controller;
  }

  controllerFor(ref?: TabRef): FakeController | undefined {
    const id = ref === undefined ? this.activeId : this.resolveRef(ref);
    return this.tabs.find((t) => t.id === id)?.controller;
  }

  resolveRef(ref: TabRef): string | undefined {
    if (typeof ref === 'number') return this.tabs[ref - 1]?.id;
    return this.tabs.find((t) => t.id === ref)?.id;
  }

  list(): TabListItem[] {
    return this.tabs.map((t) => ({ ...t.state, active: t.id === this.activeId }));
  }

  item(id: string): TabListItem {
    const t = this.tabs.find((x) => x.id === id)!;
    return { ...t.state, active: t.id === this.activeId };
  }

  create(opts: { url?: string; activate?: boolean } = {}): Tab {
    const id = `${this.space}-${this.tabs.length + 1}`;
    const rec = this.addTab(id, opts.url ?? 'https://example.test/', opts.activate ?? true);
    if (this.showing && this.activeId === id) {
      this.#mountCurrent();
      this.onViewChanged?.();
    }
    return rec as unknown as Tab;
  }

  select(ref: TabRef): Tab | undefined {
    const id = this.resolveRef(ref);
    if (!id) return undefined;
    this.activeId = id;
    if (this.showing) {
      this.#mountCurrent();
      this.onViewChanged?.();
    }
    return this.peekActive();
  }

  attach(slot: 'page' | 'pageSecondary' = 'page'): void {
    this.attachCount += 1;
    if (this.showing && this.attachedSlot !== slot) {
      const currentView = this.tabs.find((t) => t.id === this.activeId)?.view as unknown as WebContentsView | undefined;
      if (currentView && this.layers.slotView(this.attachedSlot) === currentView) {
        this.layers.setSlot(this.attachedSlot, undefined);
      }
    }
    this.attachedSlot = slot;
    this.showing = true;
    this.#mountCurrent();
    this.onViewChanged?.();
  }

  detach(): void {
    this.detachCount += 1;
    const currentView = this.tabs.find((t) => t.id === this.activeId)?.view as unknown as WebContentsView | undefined;
    this.showing = false;
    this.viewVisible = true;
    if (currentView && this.layers.slotView(this.attachedSlot) === currentView) {
      this.layers.setSlot(this.attachedSlot, undefined);
    }
    this.attachedSlot = 'page';
  }

  setViewport(bounds: ViewportRect): void {
    this.lastViewport = { ...bounds };
    this.viewportHistory.push({ ...bounds });
    if (this.showing) {
      this.layers.setBounds(this.attachedSlot, bounds);
      this.layers.setVisible(this.attachedSlot, this.viewVisible && this.layers.isViewportReady());
    }
  }

  setViewVisible(visible: boolean): void {
    this.viewVisible = visible;
    if (this.showing) {
      this.layers.setVisible(this.attachedSlot, visible && this.layers.isViewportReady());
    }
  }

  attachBelow(): boolean {
    this.attachedBelow = true;
    return true;
  }

  detachBelow(): void {
    this.attachedBelow = false;
  }

  #mountCurrent(): void {
    const current = this.tabs.find((t) => t.id === this.activeId);
    if (!current) return;
    const bounds = this.lastViewport ?? this.layers.viewport();
    this.layers.setSlot(this.attachedSlot, current.view as unknown as WebContentsView, {
      visible: this.viewVisible && this.layers.isViewportReady(),
      bounds,
    });
  }
}

class FakeBrowserWindow extends EventEmitter {
  destroyed = false;
  visible = true;
  focused = true;
  bounds: ViewportRect = { x: 0, y: 0, width: 1440, height: 920 };
  children: WebContentsView[] = [];
  contentView: {
    children: WebContentsView[];
    addChildView: (view: WebContentsView, index?: number) => void;
    removeChildView: (view: WebContentsView) => void;
  };
  webContents = new FakeWebContents('warren://shell', 'Shell');

  constructor() {
    super();
    const children = this.children;
    this.contentView = {
      children,
      addChildView(view: WebContentsView, index?: number) {
        if (typeof index === 'number') children.splice(index, 0, view);
        else children.push(view);
      },
      removeChildView(view: WebContentsView) {
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
      },
    };
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.visible;
  }

  isFocused(): boolean {
    return this.focused;
  }

  getBounds(): ViewportRect {
    return { ...this.bounds };
  }

  setBounds(next: ViewportRect): void {
    this.bounds = { ...next };
  }

  getContentSize(): [number, number] {
    return [this.bounds.width, this.bounds.height];
  }

  getOpacity(): number {
    return 1;
  }

  show(): void {
    this.visible = true;
  }

  showInactive(): void {
    this.visible = true;
  }

  hide(): void {
    this.visible = false;
  }

  focus(): void {
    this.focused = true;
  }

  blur(): void {
    this.focused = false;
  }
}

function createHarness(options: { captureThumbnailTimeoutMs?: number } = {}) {
  const win = new FakeBrowserWindow();
  const layers = new WindowLayerManager(win as unknown as BrowserWindow);
  const bgHost: BackgroundHostLike = {
    attach() {},
    setSize() {},
    detach() {},
    has: () => false,
    destroy() {},
  };
  const configs = new Map<string, EnvironmentConfig>();
  const spacesMap = new Map<string, { person: FakeSpaceTabManager; agent: FakeSpaceTabManager; active: SpaceId }>();
  const domainPrefs = new Map<string, DomainPref>();
  const dockViews: FakeView[] = [];
  const layoutModeHistory: SpaceLayoutMode[] = [];
  const pagePrefsEvents: Array<string | undefined> = [];
  const domainPrefsEvents: string[] = [];
  let changeCount = 0;

  let shieldBounds: ViewportRect | undefined;
  let shieldAttachedView: FakeView | undefined;
  let shieldObj: (ShieldLike & { view: FakeView; bounds?: ViewportRect }) | undefined;

  let leases!: LeaseCoordinator;

  const coordinator = new EnvViewCoordinator({
    window: win as unknown as BrowserWindow,
    layers,
    backgroundHost: bgHost,
    captureThumbnailTimeoutMs: options.captureThumbnailTimeoutMs,
    createDockView: () => {
      const view = new FakeView(`dock-${dockViews.length + 1}`);
      dockViews.push(view);
      return view as unknown as WebContentsView;
    },
    store: {
      domainPref: (envId, origin) => domainPrefs.get(`${envId}:${origin}`),
      setDomainPref: (envId, origin, patch) => {
        const key = `${envId}:${origin}`;
        const prev = domainPrefs.get(key) ?? { envId, origin, zoomFactor: 1, updatedAt: '2026-01-01T00:00:00.000Z' };
        const next: DomainPref = {
          envId,
          origin,
          zoomFactor: patch.zoomFactor ?? prev.zoomFactor,
          viewportPreset: patch.viewportPreset === null ? undefined : (patch.viewportPreset ?? prev.viewportPreset),
          updatedAt: '2026-01-01T00:00:00.000Z',
        };
        domainPrefs.set(key, next);
        return next;
      },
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
        if (!entry) return undefined;
        return entry[space ?? entry.active] as unknown as TabManager;
      },
      activeSpaceOf: (id) => spacesMap.get(id)?.active ?? 'person',
      touch: () => {},
      rememberRunning: () => {},
      rememberTabs: () => {},
      onSpaceEmpty: () => {},
      maxRunning: 8,
      isTabThrottlingEnabled: () => true,
    }),
    getLeases: () => leases,
    onChange: () => {
      changeCount += 1;
    },
    onDomainPrefsChanged: (envId) => {
      domainPrefsEvents.push(envId);
    },
    onPagePrefsChanged: (envId) => {
      pagePrefsEvents.push(envId);
    },
    onSpaceLayoutModeChange: (mode) => {
      layoutModeHistory.push(mode);
    },
    emitBusEvent: () => {},
  });

  leases = new LeaseCoordinator({
    getEnvironment: (id) => {
      const cfg = configs.get(id);
      return cfg ? toEnvironment(cfg, { owner: 'none' }) : undefined;
    },
    getConfig: (id) => configs.get(id),
    getControlPolicy: () => 'ask',
    getSpaceManager: (id, space = 'agent') => {
      const entry = spacesMap.get(id);
      return entry?.[space] as unknown as TabManager | undefined;
    },
    getSelectedId: () => coordinator.selected,
    getActiveSpace: (id) => spacesMap.get(id)?.active ?? 'person',
    getViewVisible: () => coordinator.viewVisible,
    getPageBounds: () => coordinator.pageBounds(),
    isSpaceSplit: (id) => coordinator.isSpaceSplit(id),
    getShieldBounds: (id) => coordinator.shieldBounds(id),
    getViewportSize: () => coordinator.viewport,
    selectSpaceView: (id, space) => coordinator.select(id, space),
    restoreDisplayedFocus: (tabs) => coordinator.restoreDisplayedFocus(tabs),
    touch: () => {},
    recordEvent: () => {},
    onChange: () => {},
    emitBusEvent: () => {},
    createShield: () => {
      const view = new FakeView('shield');
      shieldObj = {
        view,
        attached: false,
        setCallerLabel() {},
        setVisible(v: boolean) {
          view.setVisible(v);
        },
        setBounds(b: ViewportRect) {
          shieldBounds = { ...b };
          this.bounds = { ...b };
          layers.setBounds('shield', b);
        },
        destroy() {},
      };
      return shieldObj;
    },
    attachAndRaiseShield: (s, bounds) => {
      const shield = s as ShieldLike & { view: FakeView; attached: boolean; bounds?: ViewportRect };
      shield.attached = true;
      shield.bounds = { ...bounds };
      shieldBounds = { ...bounds };
      shieldAttachedView = shield.view;
      layers.setSlot('shield', shield.view as unknown as WebContentsView, { visible: true, bounds });
    },
    detachShield: (s) => {
      const shield = s as ShieldLike & { attached: boolean };
      shield.attached = false;
      shieldAttachedView = undefined;
      layers.setSlot('shield', undefined);
    },
    focusForInput: (id, space) => coordinator.focusForInput(id, space),
    ensureRenderFocus: (id, space) => coordinator.ensureRenderFocus(id, space),
    hasBackgroundHost: () => true,
  });

  function addEnv(
    id: string,
    opts: {
      personTabs?: Array<{ id: string; url: string }>;
      agentTabs?: Array<{ id: string; url: string }>;
      active?: SpaceId;
    } = {},
  ) {
    configs.set(id, createEnvironmentConfig({ id, storagePath: `/tmp/${id}`, createdBy: 'human' }));
    const person = new FakeSpaceTabManager(
      id,
      'person',
      layers,
      opts.personTabs ?? [{ id: `${id}-p1`, url: `https://person.${id}.test/` }],
    );
    const agent = new FakeSpaceTabManager(
      id,
      'agent',
      layers,
      opts.agentTabs ?? [{ id: `${id}-a1`, url: `https://agent.${id}.test/` }],
    );
    const entry = { person, agent, active: opts.active ?? ('person' as SpaceId) };
    spacesMap.set(id, entry);
    return entry;
  }

  return {
    win,
    layers,
    coordinator,
    leases,
    spacesMap,
    dockViews,
    layoutModeHistory,
    pagePrefsEvents,
    domainPrefsEvents,
    addEnv,
    getShieldBounds: () => shieldBounds,
    getShieldView: () => shieldAttachedView,
    getChangeCount: () => changeCount,
  };
}

test('EnvViewCoordinator：进入 split 双槽挂载 page + pageSecondary + shield 锁右槽 + 28px 分栏头扣除 + 基线视口与退出重置', async () => {
  const h = createHarness();
  const alpha = h.addEnv('alpha');
  const stageViewport: ViewportRect = { x: 240, y: 120, width: 1100, height: 740 };
  h.coordinator.setViewport(stageViewport);
  h.coordinator.select('alpha', 'person');

  assert.equal(h.layers.slotView('page'), alpha.person.tabs[0]!.view as unknown as WebContentsView);
  assert.equal(h.layers.slotView('pageSecondary'), undefined);

  // 为 agent 空间设置 desktop-1440 预设，验证进入/退出双面时缩放与模拟视口一致重置
  await h.coordinator.setViewportPreset('alpha', 'agent', 'desktop-1440');
  const singleScale = alpha.agent.tabs[0]!.controller.presetCalls.at(-1)!.scale;

  // 进入 split：默认分栏自动扣除 28px 分栏标题栏高度，双槽同时挂载
  const res = h.coordinator.setSpaceLayoutMode('split');
  assert.equal(res.mode, 'split');
  assert.deepEqual(h.layoutModeHistory, ['split']);
  assert.equal(h.layers.slotView('page'), alpha.person.tabs[0]!.view as unknown as WebContentsView);
  assert.equal(h.layers.slotView('pageSecondary'), alpha.agent.tabs[0]!.view as unknown as WebContentsView);
  assert.equal(alpha.person.lastViewport?.y, stageViewport.y + SPLIT_PANE_HEADER_HEIGHT);
  assert.equal(alpha.person.lastViewport?.height, stageViewport.height - SPLIT_PANE_HEADER_HEIGHT);

  const splitAgentScale = alpha.agent.tabs[0]!.controller.presetCalls.at(-1)!.scale;
  assert.ok(splitAgentScale < singleScale, '进入窄分屏后 agent 模拟缩放应缩小');

  // Agent 持锁：护盾精准锁定右侧 Agent 槽位而非左侧人工槽位
  h.leases.acquire('alpha', 'agent', 'Codex', 'agent');
  assert.equal(h.leases.shieldAttached('alpha'), true);
  assert.equal(
    h.getShieldBounds()?.x,
    (alpha.person.lastViewport?.x ?? 0) + (alpha.person.lastViewport?.width ?? 0) + 6,
  );
  assert.equal(h.getShieldBounds()?.y, stageViewport.y + SPLIT_PANE_HEADER_HEIGHT);

  // setSplitViewport 更新左右槽位并同步维护基线视口一致性
  const splitRects = {
    primary: { x: 240, y: 148, width: 497, height: 612 },
    secondary: { x: 743, y: 148, width: 497, height: 612 },
  };
  h.coordinator.setSplitViewport(splitRects);
  assert.deepEqual(alpha.person.lastViewport, splitRects.primary);
  assert.deepEqual(h.getShieldBounds(), splitRects.secondary);
  assert.deepEqual(h.layers.viewport(), { x: 240, y: 120, width: 1000, height: 640 });
  assert.equal(h.layers.isViewportReady(), true);

  // 退出 split 回到 single（person 显示，agent 退回后台）：清理 pageSecondary，且重置后台 agent 的视口与模拟缩放
  const back = h.coordinator.setSpaceLayoutMode('single');
  assert.equal(back.mode, 'single');
  assert.equal(h.layers.slotView('pageSecondary'), undefined);
  assert.equal(h.layers.slotView('page'), alpha.person.tabs[0]!.view as unknown as WebContentsView);
  assert.equal(h.leases.shieldAttached('alpha'), false);
  const restoredAgentScale = alpha.agent.tabs[0]!.controller.presetCalls.at(-1)!.scale;
  assert.ok(restoredAgentScale > splitAgentScale, '退出双面后后台 agent 空间应恢复单面容器缩放，不残留分屏缩放');
  assert.ok(
    (alpha.agent.lastViewport?.width ?? 0) > splitRects.secondary.width,
    '退出双面后后台 agent 空间视口应恢复单面基线容器',
  );

  // 空 Agent Space 进入双面时，controllerFor 懒建首个 Agent 标签后应立即通过 #reconcileDisplay 挂上 pageSecondary
  const lazy = h.addEnv('lazy', { agentTabs: [] });
  h.coordinator.select('lazy', 'person');
  assert.equal(h.coordinator.setSpaceLayoutMode('split').mode, 'split');
  assert.equal(h.layers.slotView('pageSecondary'), undefined);
  h.coordinator.controllerFor('lazy', undefined, 'agent');
  assert.equal(lazy.agent.size, 1);
  assert.equal(h.layers.slotView('pageSecondary'), lazy.agent.tabs[0]!.view as unknown as WebContentsView);
});

test('EnvViewCoordinator：split 态经 selectTab（#afterTabChange）切到带停靠 DevTools 的后台标签时自动退出 split 并对齐单面', () => {
  const h = createHarness();
  const alpha = h.addEnv('alpha', {
    personTabs: [
      { id: 'p1', url: 'https://alpha.test/p1' },
      { id: 'p2', url: 'https://alpha.test/p2' },
    ],
    agentTabs: [
      { id: 'a1', url: 'https://alpha.test/a1' },
      { id: 'a2', url: 'https://alpha.test/a2' },
    ],
    active: 'agent',
  });
  h.coordinator.setViewport({ x: 240, y: 120, width: 1100, height: 740 });
  h.coordinator.select('alpha', 'agent');

  // 先在 agent 的 a2 标签打开停靠（right）DevTools，再切回无 DevTools 的 a1，并切到 person 空间
  h.coordinator.selectTab('alpha', 'agent', 'a2');
  h.coordinator.openDevTools('alpha', 'agent', 'right');
  assert.equal(h.coordinator.getDevToolsState().open, true);
  assert.equal(h.layers.snapshot().devtools.attached, true);

  h.coordinator.selectTab('alpha', 'agent', 'a1');
  h.coordinator.selectSpace('alpha', 'person');
  assert.equal(h.coordinator.getDevToolsState().open, false);

  // 进入 split 成功（双侧当前激活标签 p1 / a1 均无停靠 DevTools）
  assert.equal(h.coordinator.setSpaceLayoutMode('split').mode, 'split');
  assert.equal(h.layers.slotView('page'), alpha.person.tabs[0]!.view as unknown as WebContentsView);
  assert.equal(h.layers.slotView('pageSecondary'), alpha.agent.tabs[0]!.view as unknown as WebContentsView);

  // 在 split 态下把后台 agent 空间切到带停靠 DevTools 的 a2：入口统一守卫须自动退出 split 并对齐到 agent
  h.coordinator.selectTab('alpha', 'agent', 'a2');
  assert.equal(h.coordinator.spaceLayoutMode, 'single');
  assert.equal(alpha.active, 'agent');
  assert.equal(h.layers.slotView('page'), alpha.agent.tabs[1]!.view as unknown as WebContentsView);
  assert.equal(h.layers.slotView('pageSecondary'), undefined);
  assert.equal(h.layers.slotView('devtools'), h.dockViews[0] as unknown as WebContentsView);
  assert.equal(h.coordinator.getDevToolsState().open, true);
  assert.equal(h.coordinator.getDevToolsState().dock, 'right');
  assert.ok(
    (alpha.agent.lastViewport?.width ?? 0) < 1100,
    '退回单面并恢复右侧停靠 DevTools 后页面宽度应扣除 DevTools 宽度',
  );

  // 对称方向：先在 person 的 p2 打开 bottom 停靠 DevTools，切回 p1 并切到 agent，再进 split 后切到 p2，须自动退出并对齐 person
  h.coordinator.closeDevTools('alpha', 'agent');
  h.coordinator.selectSpace('alpha', 'person');
  h.coordinator.selectTab('alpha', 'person', 'p2');
  h.coordinator.openDevTools('alpha', 'person', 'bottom');
  h.coordinator.selectTab('alpha', 'person', 'p1');
  h.coordinator.selectSpace('alpha', 'agent');
  assert.equal(h.coordinator.setSpaceLayoutMode('split').mode, 'split');

  h.coordinator.selectTab('alpha', 'person', 'p2');
  assert.equal(h.coordinator.spaceLayoutMode, 'single');
  assert.equal(alpha.active, 'person');
  assert.equal(h.layers.slotView('page'), alpha.person.tabs[1]!.view as unknown as WebContentsView);
  assert.equal(h.layers.slotView('pageSecondary'), undefined);
  assert.equal(h.coordinator.getDevToolsState().open, true);
  assert.equal(h.coordinator.getDevToolsState().dock, 'bottom');
});

test('EnvViewCoordinator：split 态 detach 独立窗口 DevTools 右键检查非激活侧保持 split 不拆屏', () => {
  const h = createHarness();
  const alpha = h.addEnv('alpha', { active: 'person' });
  h.coordinator.setViewport({ x: 240, y: 120, width: 1100, height: 740 });
  h.coordinator.setDevToolsDock('detach');
  h.coordinator.select('alpha', 'person');
  assert.equal(h.coordinator.setSpaceLayoutMode('split').mode, 'split');

  // 当前激活空间是 person，右键检查右侧非激活 agent 侧
  h.coordinator.inspectAt('alpha', 'agent', 120, 80);

  assert.equal(h.coordinator.spaceLayoutMode, 'split');
  assert.equal(alpha.active, 'person');
  assert.equal(h.layers.slotView('page'), alpha.person.tabs[0]!.view as unknown as WebContentsView);
  assert.equal(h.layers.slotView('pageSecondary'), alpha.agent.tabs[0]!.view as unknown as WebContentsView);
  assert.equal(h.layers.slotView('devtools'), undefined);
  assert.equal(alpha.agent.tabs[0]!.webContents.openDevToolsCalls.length, 1);
  assert.equal(alpha.agent.tabs[0]!.webContents.openDevToolsCalls[0]?.mode, 'detach');
  assert.equal(h.coordinator.getDevToolsState().open, true);
  assert.equal(h.coordinator.getDevToolsState().dock, 'detach');
});

test('EnvViewCoordinator：非选中环境停机绝不清理当前选中环境的 pageSecondary 与 split 状态', () => {
  const h = createHarness();
  const alpha = h.addEnv('alpha');
  h.addEnv('beta');
  h.coordinator.setViewport({ x: 240, y: 120, width: 1100, height: 740 });
  h.coordinator.select('alpha', 'person');
  assert.equal(h.coordinator.setSpaceLayoutMode('split').mode, 'split');

  const expectedPrimary = alpha.person.tabs[0]!.view as unknown as WebContentsView;
  const expectedSecondary = alpha.agent.tabs[0]!.view as unknown as WebContentsView;
  assert.equal(h.layers.slotView('page'), expectedPrimary);
  assert.equal(h.layers.slotView('pageSecondary'), expectedSecondary);

  // 非选中环境 beta 停机/清理选中：alpha 的 split 与 pageSecondary 纹丝不动
  h.coordinator.onEnvironmentStopped('beta');
  h.coordinator.clearSelectedIf('beta');
  assert.equal(h.coordinator.selected, 'alpha');
  assert.equal(h.coordinator.spaceLayoutMode, 'split');
  assert.equal(h.layers.slotView('page'), expectedPrimary);
  assert.equal(h.layers.slotView('pageSecondary'), expectedSecondary);

  // 当前选中环境 alpha 停机：才清理 pageSecondary 并退回 single
  h.coordinator.onEnvironmentStopped('alpha');
  assert.equal(h.coordinator.spaceLayoutMode, 'single');
  assert.equal(h.layers.slotView('pageSecondary'), undefined);
});

test('EnvViewCoordinator：focusForInput 在双面态不抢走对侧人工焦点，单面态正常聚焦', async () => {
  const h = createHarness();
  const alpha = h.addEnv('alpha', { active: 'agent' });
  h.coordinator.setViewport({ x: 240, y: 120, width: 1100, height: 740 });
  h.coordinator.select('alpha', 'agent');
  assert.equal(h.coordinator.setSpaceLayoutMode('split').mode, 'split');

  const personTab = alpha.person.tabs[0]!;
  const agentTab = alpha.agent.tabs[0]!;
  personTab.webContents.focused = true;

  // 双面态即使 activeSpace === 'agent'，Agent 侧输入也只走 emulateFocus，绝不调 wc.focus() 抢左侧人工焦点
  await h.coordinator.focusForInput('alpha', 'agent');
  assert.equal(agentTab.webContents.focusCount, 0);
  assert.equal(agentTab.controller.emulateFocusCount, 1);

  // 双面态右侧 agent 视图聚焦时，对左侧 person 调 focusForInput 也不抢焦点
  personTab.webContents.focused = false;
  agentTab.webContents.focused = true;
  alpha.active = 'person';
  await h.coordinator.focusForInput('alpha', 'person');
  assert.equal(personTab.webContents.focusCount, 0);
  assert.equal(personTab.controller.emulateFocusCount, 1);

  // 对侧未聚焦且目标为 person 时允许正常聚焦
  agentTab.webContents.focused = false;
  const personClearBefore = personTab.controller.clearEmulatedFocusCount;
  await h.coordinator.focusForInput('alpha', 'person');
  assert.equal(personTab.webContents.focusCount, 1);
  assert.equal(personTab.controller.clearEmulatedFocusCount, personClearBefore + 1);

  // 退回单面 agent 态后，focusForInput('alpha', 'agent') 恢复正常原生聚焦
  h.coordinator.selectSpace('alpha', 'agent');
  const agentClearBefore = agentTab.controller.clearEmulatedFocusCount;
  await h.coordinator.focusForInput('alpha', 'agent');
  assert.equal(agentTab.webContents.focusCount, 1);
  assert.equal(agentTab.controller.clearEmulatedFocusCount, agentClearBefore + 1);
});

test('EnvViewCoordinator：captureThumbnails 限制并发 3、超时兜底与错误隔离，且 withTimeout 正常工作', async () => {
  const fast = await withTimeout(Promise.resolve('ok'), 200, 'capture timeout');
  assert.equal(fast, 'ok');
  await assert.rejects(() => withTimeout(new Promise<string>(() => {}), 20, 'capture timeout'), /capture timeout/);

  const h = createHarness({ captureThumbnailTimeoutMs: 50 });
  let inFlight = 0;
  let maxInFlight = 0;

  // 5 个正常环境（其中 env-1 宽度 1280 需缩至 960）+ 1 个抛错环境 + 1 个永久挂起触发超时的环境
  for (let i = 1; i <= 5; i += 1) {
    const env = h.addEnv(`env-${i}`);
    env.person.tabs[0]!.webContents.captureHandler = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 18));
      inFlight -= 1;
      return new FakeNativeImage({
        width: i === 1 ? 1280 : 400,
        height: 300,
        dataUrl: `data:image/png;base64,env-${i}`,
      });
    };
  }

  const errEnv = h.addEnv('env-err');
  errEnv.person.tabs[0]!.webContents.captureHandler = async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    inFlight -= 1;
    throw new Error('gpu capture failed');
  };

  const hangEnv = h.addEnv('env-hang');
  hangEnv.person.tabs[0]!.webContents.captureHandler = () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise<FakeNativeImage>(() => {
      // 超时之后在测试结束前释放计数模拟底层任务迟到结束
      const t = setTimeout(() => {
        inFlight = Math.max(0, inFlight - 1);
      }, 150);
      t.unref?.();
    });
  };

  const items = await h.coordinator.captureThumbnails([
    'env-1',
    'env-2',
    'env-3',
    'env-4',
    'env-5',
    'env-err',
    'env-hang',
    'env-stopped',
  ]);
  const byId = new Map(items.map((item) => [item.envId, item]));

  assert.equal(items.length, 8);
  assert.ok(maxInFlight <= 3, `并发度不应超过 3，实测 ${maxInFlight}`);
  assert.equal(maxInFlight, 3, '应跑满并发上限 3');

  assert.equal(byId.get('env-1')?.dataUrl, 'data:image/png;base64,env-1@w960');
  for (let i = 2; i <= 5; i += 1) {
    assert.equal(byId.get(`env-${i}`)?.dataUrl, `data:image/png;base64,env-${i}`);
    assert.equal(byId.get(`env-${i}`)?.error, undefined);
  }
  assert.equal(byId.get('env-err')?.dataUrl, undefined);
  assert.equal(byId.get('env-err')?.error, 'gpu capture failed');
  assert.equal(byId.get('env-hang')?.dataUrl, undefined);
  assert.equal(byId.get('env-hang')?.error, 'capture timeout');
  assert.equal(byId.get('env-stopped')?.error, 'environment not running');
});

test('EnvViewCoordinator：DevTools 外部关闭与无 origin 页 setZoom/setViewportPreset 均触发 onPagePrefsChanged', async () => {
  const h = createHarness();
  const alpha = h.addEnv('alpha', {
    personTabs: [{ id: 'alpha-p1', url: 'about:blank' }],
  });
  h.coordinator.select('alpha');
  h.coordinator.setViewport({ x: 0, y: 0, width: 1280, height: 800 });

  // 1. 无 origin 页（about:blank）缩放与视口预设仍触发 pagePrefs（不误发 domainPrefs）
  const z = h.coordinator.setZoom('alpha', 'person', 'in');
  assert.equal(z.factor, 1.1);
  assert.deepEqual(h.domainPrefsEvents, []);
  assert.deepEqual(h.pagePrefsEvents, ['alpha']);

  await h.coordinator.setViewportPreset('alpha', 'person', 'mobile-390');
  assert.deepEqual(h.domainPrefsEvents, []);
  assert.deepEqual(h.pagePrefsEvents, ['alpha', 'alpha']);

  // 2. 打开并模拟 DevTools 外部关闭事件 -> 触发 onPagePrefsChanged 同步顶栏状态
  h.pagePrefsEvents.length = 0;
  h.coordinator.openDevTools('alpha', 'person', 'right');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const openEvents = h.pagePrefsEvents.length;
  assert.ok(openEvents >= 1, '打开 DevTools 应触发 pagePrefs');

  const wc = alpha.person.active()!.webContents as unknown as FakeWebContents;
  wc.emit('devtools-closed');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(h.pagePrefsEvents.length > openEvents, 'DevTools 外部关闭应触发 pagePrefs');
  assert.equal(h.pagePrefsEvents.at(-1), 'alpha');
});

void test('EnvViewCoordinator：7 层原生视窗槽顺序契约、setSplitViewport 非法矩形拒绝与隐藏窗口跳过抓图', async () => {
  assert.deepEqual(LAYER_SLOTS, ['below', 'page', 'pageSecondary', 'devtools', 'shield', 'splitter', 'overlay']);

  const h = createHarness();
  const alpha = h.addEnv('alpha');
  const stageViewport: ViewportRect = { x: 200, y: 100, width: 1000, height: 700 };
  h.coordinator.setViewport(stageViewport);
  h.coordinator.select('alpha', 'person');
  assert.equal(h.coordinator.setSpaceLayoutMode('split').mode, 'split');

  // 挂齐 below -> page -> pageSecondary -> devtools -> shield -> splitter -> overlay 校验严格底→顶顺序
  const belowView = new FakeView('below') as unknown as WebContentsView;
  const splitterView = new FakeView('splitter') as unknown as WebContentsView;
  const overlayView = new FakeView('overlay') as unknown as WebContentsView;
  h.layers.setSlot('below', belowView, { visible: true, bounds: stageViewport });
  h.leases.acquire('alpha', 'agent', 'Bot', 'agent');
  h.layers.setSlot('splitter', splitterView, { visible: true, bounds: { x: 700, y: 100, width: 6, height: 700 } });
  h.layers.setSlot('overlay', overlayView, { visible: true, bounds: stageViewport });

  const pageView = alpha.person.tabs[0]!.view as unknown as WebContentsView;
  const secView = alpha.agent.tabs[0]!.view as unknown as WebContentsView;
  const shieldView = h.getShieldView() as unknown as WebContentsView;
  assert.deepEqual(h.win.children, [belowView, pageView, secView, shieldView, splitterView, overlayView]);

  // 非法 split 矩形（零宽高或 NaN）必须静默拒绝，不污染现有布局
  const beforePrimary = { ...alpha.person.lastViewport! };
  h.coordinator.setSplitViewport({
    primary: { x: 0, y: 0, width: 0, height: 500 },
    secondary: { x: 10, y: 0, width: 500, height: 500 },
  });
  h.coordinator.setSplitViewport({
    primary: { x: Number.NaN, y: 0, width: 500, height: 500 },
    secondary: { x: 500, y: 0, width: 500, height: 500 },
  });
  assert.deepEqual(alpha.person.lastViewport, beforePrimary);

  // 空请求列表返回 []；窗口隐藏时 captureThumbnails 跳过 capturePage 返回 WINDOW_HIDDEN 且去重
  let captureCalls = 0;
  alpha.person.tabs[0]!.webContents.captureHandler = async () => {
    captureCalls += 1;
    return new FakeNativeImage();
  };
  assert.deepEqual(await h.coordinator.captureThumbnails([]), []);
  h.coordinator.hideWindow();
  const hidden = await h.coordinator.captureThumbnails(['alpha', 'alpha']);
  assert.equal(hidden.length, 1);
  assert.equal(hidden[0]?.skippedReason, 'WINDOW_HIDDEN');
  assert.equal(captureCalls, 0);
});
