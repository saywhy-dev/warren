import type { BrowserWindow } from 'electron';
import type { BrowserController } from './browser/controller.ts';
import type { CookieFilter, CookieInput } from './browser/cookies.ts';
import { wireDownloads } from './browser/downloads.ts';
import { readUrlsConcurrently, type BatchReadOptions, type BatchReadResult } from './browser/ops/batch-reader.ts';
import {
  captureStartupEnvSnapshot,
  diffEffectiveSettings,
  resolveEffectiveSettings,
  type StartupEnvSnapshot,
} from './domain/effective-settings.ts';
import { makeEvent, type EnvironmentPatch } from './domain/environment.ts';
import type { ReclaimTrigger } from './domain/reclaim-policy.ts';
import type { RawEnvProcessInfo, RawShellProcessInfo } from './domain/memory.ts';
import { ONBOARDING_DEMO_ENV_ID, ONBOARDING_DEMO_ENV_NAME, demoUrl } from './demo-page.ts';
import {
  LeaseCoordinator,
  type FinishSessionResult,
  type LeaseHandle,
  type ReleaseLeaseResult,
} from './env/lease-coordinator.ts';
import { EnvLifecycle, SPACE_IDS, type HibernateGuardResult } from './env/lifecycle.ts';
import type { WindowSurfaceTargetLike } from './env/preview-capture-queue.ts';
import { EnvSessionFactory } from './env/session-factory.ts';
import { EnvViewCoordinator } from './env/view-coordinator.ts';
import { InputShield, type ShieldTheme } from './input-shield.ts';
import type { Store } from './store.ts';
import { newTabUrl, type TabListItem } from './tabs.ts';
import type { ConsoleEntry, NetworkEntry } from './telemetry.ts';
import type { WindowLayerManager } from './ui/layer-manager.ts';
import { validateNavigationUrl, validateNewEnvironmentId } from '../shared/validation.ts';
import type {
  BrowserShortcut,
  ControlSummary,
  CookieSummary,
  Creator,
  DevToolsDockMode,
  DownloadItemInfo,
  EnvRunPhase,
  Environment,
  EnvironmentSpace,
  EnvironmentStatus,
  EnvironmentThumbnailItem,
  FindInPageResult,
  Group,
  NavigationAction,
  NavigationState,
  PageKey,
  PluginBusEvent,
  PluginBusEventType,
  PreviewCaptureMode,
  PreviewRequest,
  AppSettings,
  ResolvedEffectiveSettings,
  ShieldDockAnchor,
  SnapshotRequestOptions,
  SpaceId,
  SpaceLayoutMode,
  SplitViewportRects,
  TabRef,
  TelemetryCursorPage,
  TelemetryEnvStats,
  TelemetryHealthState,
  VersionedSnapshotResult,
  ViewportPresetId,
  ViewportRect,
  WindowSurfaceState,
} from '../shared/types.ts';

export type { LeaseHandle };

export type WorkspaceChangeHint =
  | { kind: 'env'; envId: string; reason?: string }
  | { kind: 'envRemoved'; envId: string; reason?: string }
  | { kind: 'group'; groupId: string; reason?: string }
  | { kind: 'groupRemoved'; groupId: string; reason?: string }
  | { kind: 'selection'; reason?: string }
  | { kind: 'domainPrefs'; envId?: string }
  | { kind: 'all'; reason?: string };

export interface EnvironmentManagerOptions {
  layers?: WindowLayerManager;
  startupEnv?: StartupEnvSnapshot;
  monoNow?: () => number;
  onWorkspaceChange?: (hint: WorkspaceChangeHint) => void;
  onDomainPrefsChanged?: (envId: string) => void;
  onPagePrefsChanged?: (envId?: string) => void;
  onTargetUrl?: (payload: { envId: string; url: string }) => void;
  onFindResult?: (result: FindInPageResult) => void;
  onSurfaceStateChange?: (state: WindowSurfaceState) => void;
  onDownloadsChanged?: () => void;
  onPluginShortcutInput?: (event: Electron.Event, input: Electron.Input) => boolean;
  onBusEvent?: (event: PluginBusEvent) => void;
}

function spaceLabel(space: SpaceId): string {
  return space === 'person' ? '我的空间' : 'Agent 空间';
}

function deriveEnvironmentStatus(phase: EnvRunPhase): EnvironmentStatus {
  switch (phase) {
    case 'starting':
    case 'waking':
    case 'queued':
      return 'starting';
    case 'ready':
    case 'hibernating':
    case 'stopping':
      return 'running';
    case 'dormant':
      return 'dormant';
    case 'failed':
      return 'error';
    case 'stopped':
    case 'removed':
    default:
      return 'stopped';
  }
}

export class EnvironmentManager {
  #store: Store;
  #window: BrowserWindow;
  #onChange: () => void;
  #options: EnvironmentManagerOptions;
  #startupEnv: StartupEnvSnapshot;
  #resolvedSettings: ResolvedEffectiveSettings;
  #inFlightCommands = new Map<string, number>();
  #demoEnvIds = new Set<string>();
  #reconfigStats = { lifecycle: 0, capacity: 0, lease: 0, views: 0 };
  #sessions: EnvSessionFactory;
  #leases: LeaseCoordinator;
  #views: EnvViewCoordinator;
  #lifecycle: EnvLifecycle;
  #activeWorkspaceHints?: WorkspaceChangeHint[];

  constructor(store: Store, window: BrowserWindow, onChange: () => void, options: EnvironmentManagerOptions = {}) {
    this.#store = store;
    this.#window = window;
    this.#onChange = onChange;
    this.#options = options;
    this.#startupEnv = options.startupEnv ?? captureStartupEnvSnapshot(process.env);
    this.#resolvedSettings = resolveEffectiveSettings(this.#store.appSettings(), this.#startupEnv);

    this.#sessions = new EnvSessionFactory({
      store,
      onChange: this.#emitChange,
      hasActiveDownload: (id) => this.#views.downloads(id).some((item) => item.state === 'progressing'),
      emitBusEvent: (type, envId, payload) => this.#emitBusEvent(type, envId, payload),
    });

    this.#views = new EnvViewCoordinator({
      window,
      layers: options.layers,
      store,
      sessions: this.#sessions,
      getLifecycle: () => this.#lifecycle,
      getLeases: () => this.#leases,
      onChange: this.#emitChange,
      onDomainPrefsChanged: options.onDomainPrefsChanged,
      onPagePrefsChanged: options.onPagePrefsChanged,
      onTargetUrl: options.onTargetUrl,
      onFindResult: options.onFindResult,
      onDevToolsSizeCommitted: (mode, size) => {
        this.#store.setAppSettings(mode === 'right' ? { devtoolsRightSize: size } : { devtoolsBottomSize: size });
      },
      onSpaceLayoutModeChange: (mode) => {
        if (!this.#window.isDestroyed() && !this.#window.webContents.isDestroyed()) {
          this.#window.webContents.send('env:spaceLayoutMode', mode);
        }
      },
      onSurfaceStateChange: options.onSurfaceStateChange,
      onPluginShortcutInput: (event, input) => Boolean(options.onPluginShortcutInput?.(event, input)),
      emitBusEvent: (type, envId, payload) => this.#emitBusEvent(type, envId, payload),
    });

    this.#leases = new LeaseCoordinator({
      getEnvironment: (id) => this.get(id),
      getConfig: (id) => this.#store.configFor(id),
      getControlPolicy: () => this.#store.appSettings().controlPolicy,
      getSpaceManager: (id, space) => this.#lifecycle.spaceManager(id, space),
      getSelectedId: () => this.#views.selected,
      getActiveSpace: (id) => this.#lifecycle.activeSpaceOf(id),
      getViewVisible: () => this.#views.viewVisible,
      getPageBounds: () => this.#views.pageBounds(),
      isSpaceSplit: (id) => this.#views.isSpaceSplit(id),
      getShieldBounds: (id) => this.#views.shieldBounds(id),
      getViewportSize: () => this.#views.viewport,
      selectSpaceView: (id, space) => this.#views.select(id, space),
      restoreDisplayedFocus: (selected) => this.#views.restoreDisplayedFocus(selected),
      touch: (id) => this.#lifecycle.touch(id),
      recordEvent: (type, message, actor, envId) => this.#store.record(makeEvent(type, message, actor, envId)),
      onChange: this.#emitChange,
      emitBusEvent: (type, envId, payload) => this.#emitBusEvent(type, envId, payload),
      createShield: (_id, onTakeover, onFinish, onOpenInspector) =>
        new InputShield({ layers: this.#views.layers, onTakeover, onFinish, onOpenInspector }),
      onOpenInspector: (envId, tab) => {
        if (!this.#window.isDestroyed() && !this.#window.webContents.isDestroyed()) {
          this.#window.webContents.send('shield:openInspector', { envId, tab });
        }
      },
      attachAndRaiseShield: (shield, bounds) => {
        const inputShield = shield as InputShield;
        inputShield.attach(this.#window, bounds);
        inputShield.raise(this.#window);
      },
      detachShield: (shield) => (shield as InputShield).detach(this.#window),
      focusForInput: (id, space) => this.#views.focusForInput(id, space),
      ensureRenderFocus: (id, space) => this.#views.ensureRenderFocus(id, space),
      hasBackgroundHost: () => this.#views.hasBackgroundHost(),
      onLeaseStateChanged: (id, active) => this.#lifecycle.setLeaseActive(id, active),
      hasInFlightCommand: (id) => (this.#inFlightCommands.get(id) ?? 0) > 0,
      leaseTtlMs: () => this.#resolvedSettings.effectiveLeaseTtlMs,
    });

    this.#lifecycle = new EnvLifecycle({
      store,
      startupEnv: this.#startupEnv,
      maxRunning: this.#resolvedSettings.effectiveMaxRunning,
      idleMs: this.#resolvedSettings.effectiveIdleMs,
      tabSleepMs: (this.#resolvedSettings.effective.tabSleepMinutes ?? 0) * 60_000,
      lazyRestoreTabs: this.#resolvedSettings.effective.lazyRestoreTabs,
      throttleBackgroundTabs: this.#resolvedSettings.effective.throttleBackgroundTabs,
      lruEvictAction: this.#resolvedSettings.effective.lruEvictAction,
      pinnedEnvIds: this.#resolvedSettings.effective.pinnedEnvIds,
      monoNow: options.monoNow,
      prepareSession: (id, config) => this.#sessions.prepareSession(id, config),
      prepareWakeSession: (id, config) => this.#sessions.prepareWakeSession(id, config),
      syncSessionNetwork: async (id, cfg, opts) => {
        await this.#sessions.syncSessionNetwork(id, cfg, undefined, opts);
      },
      ensureNetworkSynced: (id) => this.#sessions.ensureNetworkSynced(id),
      clearStorageData: (id) => this.#sessions.clearStorageData(id),
      dropNet: (id) => this.#sessions.drop(id),
      wireDownloads: (ses, id, pendingFor) =>
        wireDownloads(
          ses,
          id,
          pendingFor,
          (type, message) => this.#store.record(makeEvent(type, message, 'system', id)),
          () => this.#options.onDownloadsChanged?.(),
        ),
      attachSessionTelemetry: (ses) => this.#sessions.attachSessionTelemetry(ses),
      detachNet: (id) => this.#sessions.detachNet(id),
      detachTelemetry: (id) => this.#sessions.detachTelemetry(id),
      clearTelemetry: (id) => this.#sessions.clearTelemetry(id),
      isNetBusy: (id) => this.#sessions.isNetBusy(id),
      createSpaceManager: (id, space, ses, trustedCa, pending) =>
        this.#views.createSpaceManager(id, space, ses, () => this.#sessions.trustedCaFor(id) ?? trustedCa, pending),
      newTabUrl,
      decorate: (env) => this.#decorate(env),
      selectEnv: (id) => this.#views.select(id),
      clearSelectedIf: (id) => this.#views.clearSelectedIf(id),
      getSelectedId: () => this.#views.selected,
      hasLiveLease: (id) => Boolean(this.#leases.liveLease(id)),
      hasManagedSession: (id) => Boolean(this.#leases.agentSession(id)?.active),
      inFlightCommands: (id) => this.#inFlightCommands.get(id) ?? 0,
      clearLeaseAndShield: (id) => {
        this.#leases.clearEnv(id);
        this.#views.clearEnvPresets(id);
        this.#views.onEnvironmentStopped(id);
      },
      closeEnvDevTools: (spaces) => this.#views.closeEnvDevTools(spaces),
      destroyAllDevTools: () => this.#views.destroyAllDevTools(),
      onChange: this.#emitChange,
      onSweep: () => {
        const pruned = this.#leases.pruneExpiredLeases();
        const inactiveChanged = this.#leases.checkInactiveTransitions();
        if (pruned > 0 || inactiveChanged) this.#emitChange();
      },
      emitBusEvent: (type, envId, payload) => this.#emitBusEvent(type, envId, payload),
    });
  }

  // ── 视图、标签、窗口与导航 ─────────────────────────────────────────

  selectSpace(id: string, space: SpaceId): void {
    this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:selectSpace' }], () =>
      this.#views.selectSpace(id, space),
    );
  }
  select(id: string, space?: SpaceId): void {
    const prev = this.#views.selected;
    const hints: WorkspaceChangeHint[] = [
      { kind: 'env', envId: id, reason: 'env:select' },
      { kind: 'selection', reason: 'env:select' },
    ];
    if (prev && prev !== id) {
      hints.push({ kind: 'env', envId: prev, reason: 'env:select' });
    }
    this.#withWorkspaceHints(hints, () => {
      this.#views.select(id, space);
    });
  }
  selectedId(): string | undefined {
    return this.#views.selected;
  }
  setViewport(viewport: ViewportRect): void {
    this.#views.setViewport(viewport);
  }
  setSpaceLayoutMode(mode: SpaceLayoutMode): { mode: SpaceLayoutMode } {
    return this.#views.setSpaceLayoutMode(mode);
  }
  setSplitViewport(rects: SplitViewportRects): void {
    this.#views.setSplitViewport(rects);
  }
  setVisiblePreviewKeys(keys: ReadonlyArray<PageKey>): void {
    this.#views.setVisiblePreviewKeys(keys);
  }
  clearVisiblePreviewKeys(): void {
    this.#views.clearVisiblePreviewKeys();
  }
  captureThumbnails(
    requests?: ReadonlyArray<string | PreviewRequest>,
    options?: { mode?: PreviewCaptureMode },
  ): Promise<EnvironmentThumbnailItem[]> {
    return this.#views.captureThumbnails(requests, options);
  }
  windowSurfaceState(): WindowSurfaceState {
    return this.#views.windowSurfaceState();
  }
  attachSurfaceWindow(win: WindowSurfaceTargetLike, options?: { startHidden?: boolean }): () => void {
    return this.#views.attachSurfaceWindow(win, options);
  }
  snapshotTarget(id: string, space: SpaceId, options?: SnapshotRequestOptions): Promise<VersionedSnapshotResult> {
    return this.#views.snapshotTarget(id, space, options);
  }
  reloadTab(
    id: string,
    space: SpaceId,
    ref: TabRef,
    options?: { hard?: boolean; expectedDocumentVersion?: number },
  ): Promise<TabListItem> {
    return this.#views.reloadTab(id, space, ref, options);
  }
  setViewVisible(visible: boolean): void {
    this.#views.setViewVisible(visible);
  }
  openDevTools(id: string, space: SpaceId = 'agent', dock?: DevToolsDockMode): void {
    this.#views.openDevTools(id, space, dock);
  }
  closeDevTools(id: string, space: SpaceId = 'agent'): void {
    this.#views.closeDevTools(id, space);
  }
  inspectAt(id: string, space: SpaceId, x: number, y: number): void {
    this.#views.inspectAt(id, space, x, y);
  }
  setDevToolsDock(dock: DevToolsDockMode, size?: number): void {
    this.#views.setDevToolsDock(dock, size);
  }
  getDevToolsState(): { open: boolean; dock: DevToolsDockMode; size: number } {
    return this.#views.getDevToolsState();
  }
  findInPage(id: string, space: SpaceId, text: string, options: { forward?: boolean; findNext?: boolean } = {}): void {
    this.#views.findInPage(id, space, text, options);
  }
  stopFindInPage(id: string, space: SpaceId): void {
    this.#views.stopFindInPage(id, space);
  }
  setZoom(id: string, space: SpaceId, mode: 'in' | 'out' | 'reset' | number): { factor: number } {
    return this.#views.setZoom(id, space, mode);
  }
  getZoom(id: string, space: SpaceId): { factor: number } {
    return this.#views.getZoom(id, space);
  }
  setViewportPreset(id: string, space: SpaceId, preset: ViewportPresetId): Promise<{ preset: ViewportPresetId }> {
    return this.#views.setViewportPreset(id, space, preset);
  }
  getViewportPreset(id: string, space: SpaceId): { preset: ViewportPresetId } {
    return this.#views.getViewportPreset(id, space);
  }
  downloads(id?: string): DownloadItemInfo[] {
    return this.#views.downloads(id);
  }
  revealDownload(downloadId: string): void {
    this.#views.revealDownload(downloadId);
  }
  printPage(id: string, space: SpaceId): void {
    this.#views.printPage(id, space);
  }
  savePageAs(id: string, space: SpaceId): Promise<{ saved: boolean; path?: string }> {
    return this.#views.savePageAs(id, space);
  }
  focusWindow(): { x: number; y: number; width: number; height: number } {
    return this.#views.focusWindow();
  }
  hideWindow(): void {
    this.#views.hideWindow();
  }
  showWindow(focus = false): void {
    this.#views.showWindow(focus);
  }
  focusDisplayedPage(id?: string): void {
    this.#views.focusDisplayedPage(id);
  }
  focusForInput(id: string, space: SpaceId = 'agent'): Promise<void> {
    return this.#views.focusForInput(id, space);
  }
  ensureRenderFocus(id: string, space: SpaceId = 'agent'): Promise<void> {
    return this.#views.ensureRenderFocus(id, space);
  }
  evalInRenderer<T = unknown>(script: string): Promise<T> {
    return this.#views.evalInRenderer<T>(script);
  }
  sendShortcut(shortcut: BrowserShortcut): void {
    this.#views.sendShortcut(shortcut);
  }
  layout() {
    return this.#views.layout();
  }

  pageBounds(): ViewportRect {
    return this.#views.pageBounds();
  }
  controllerFor(id: string, ref?: TabRef, space: SpaceId = 'agent'): BrowserController {
    return this.#views.controllerFor(id, ref, space);
  }
  tabsOf(id: string, space?: SpaceId): TabListItem[] {
    return this.#views.tabsOf(id, space);
  }
  newTab(
    id: string,
    url?: string,
    options?: { activate?: boolean; openedBy?: 'human' | 'agent' | 'popup' },
    space?: SpaceId,
  ): TabListItem {
    const safeUrl = url !== undefined && url !== '' ? validateNavigationUrl(url) : url;
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:tab' }], () =>
      this.#views.newTab(id, safeUrl, options, space),
    );
  }
  muteTab(id: string, space: SpaceId, ref: TabRef, muted: boolean): TabListItem {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:tab' }], () =>
      this.#views.muteTab(id, space, ref, muted),
    );
  }
  sleepTab(id: string, space: SpaceId, ref: TabRef): boolean {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:tab' }], () =>
      this.#views.sleepTab(id, space, ref),
    );
  }
  sleepIdleTabs(id?: string): number {
    return this.#lifecycle.sleepIdleTabs(id);
  }
  reorderTab(id: string, space: SpaceId, from: number, to: number): TabListItem[] {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:tab' }], () =>
      this.#views.reorderTab(id, space, from, to),
    );
  }
  closeTabs(id: string, space: SpaceId, ref: TabRef, mode: 'others' | 'right'): void {
    this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:tab' }], () => {
      this.#views.closeTabs(id, space, ref, mode);
    });
  }
  closeAgentTabs(id: string, space: SpaceId): number {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:tab' }], () =>
      this.#views.closeAgentTabs(id, space),
    );
  }
  reopenTab(id: string, space?: SpaceId): TabListItem {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:tab' }], () =>
      this.#views.reopenTab(id, space),
    );
  }
  selectTab(id: string, space: SpaceId, ref: TabRef): TabListItem {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:tab' }], () =>
      this.#views.selectTab(id, space, ref),
    );
  }
  closeTab(id: string, space: SpaceId, ref: TabRef): void {
    this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:tab' }], () => {
      this.#views.closeTab(id, space, ref);
    });
  }
  navState(id: string, space?: SpaceId): NavigationState | undefined {
    return this.#views.navState(id, space);
  }
  humanNavigate(id: string, action: NavigationAction, space?: SpaceId): NavigationState {
    if (action.kind === 'goto') {
      const safeUrl = validateNavigationUrl(action.url);
      return this.#views.humanNavigate(id, { ...action, url: safeUrl }, space);
    }
    return this.#views.humanNavigate(id, action, space);
  }

  // ── 遥测 / 网络拦截 / 扩展 / Cookie ────────────────────────────────

  consoleEntries(id: string): ConsoleEntry[] {
    return this.#sessions.consoleEntries(id);
  }
  networkEntries(id: string): NetworkEntry[] {
    return this.#sessions.networkEntries(id);
  }
  networkEntriesSince(id: string, afterId: number, limit?: number): NetworkEntry[] {
    return this.#sessions.networkEntriesSince(id, afterId, limit);
  }
  consolePage(id: string, options?: { sinceId?: number; limit?: number }): TelemetryCursorPage<ConsoleEntry> {
    return this.#sessions.consolePage(id, options);
  }
  networkPage(id: string, options?: { sinceId?: number; limit?: number }): TelemetryCursorPage<NetworkEntry> {
    return this.#sessions.networkPage(id, options);
  }
  telemetryStats(id: string): TelemetryEnvStats {
    return this.#sessions.telemetryStats(id);
  }
  clearEnvTelemetry(id: string): TelemetryEnvStats {
    return this.#sessions.clearEnvTelemetry(id);
  }
  retryTelemetryWrites(): TelemetryHealthState {
    return this.#sessions.retryTelemetryWrites();
  }
  netRules(id: string) {
    return this.#sessions.netRules(id);
  }
  netHits(id: string, limit?: number) {
    return this.#sessions.netHits(id, limit);
  }
  netAddRule(id: string, input: unknown, actor: 'agent' | 'human') {
    return this.#sessions.netAddRule(id, input, actor);
  }
  netPassthrough(
    id: string,
    input: { match: string; isRegex?: boolean; method?: string; forMs: number },
    actor: 'agent' | 'human',
  ) {
    return this.#sessions.netPassthrough(id, input, actor);
  }
  netSetRuleEnabled(id: string, ruleId: string, enabled: boolean, actor: 'agent' | 'human') {
    return this.#sessions.netSetRuleEnabled(id, ruleId, enabled, actor);
  }
  netRemoveRule(id: string, ruleId: string, actor: 'agent' | 'human') {
    return this.#sessions.netRemoveRule(id, ruleId, actor);
  }
  netRecord(id: string, action: string, output: string | undefined, actor: 'agent' | 'human') {
    return this.#sessions.netRecord(id, action, output, actor);
  }
  netReplay(id: string, action: string, file: string | undefined, offline: boolean, actor: 'agent' | 'human') {
    return this.#sessions.netReplay(id, action, file, offline, actor);
  }
  netBody(id: string, index: number) {
    return this.#sessions.netBody(id, index);
  }
  extensionsOf(id: string): Promise<{ id: string; dir: string }[]> {
    return this.#sessions.extensionsOf(id);
  }
  extensionAdd(id: string, srcDir: string, name?: string): Promise<{ id: string; dir: string }> {
    return this.#sessions.extensionAdd(id, srcDir, name);
  }
  extensionRemove(id: string, name: string): Promise<{ removed: boolean }> {
    return this.#sessions.extensionRemove(id, name);
  }
  cookieNames(id: string, url?: string): Promise<CookieSummary[]> {
    return this.#sessions.cookieNames(id, url);
  }
  cookieCopy(from: string, to: string, filter: CookieFilter = {}): Promise<{ copied: number; names: string[] }> {
    return this.#sessions.cookieCopy(from, to, filter);
  }
  cookieImport(id: string, cookies: CookieInput[]): Promise<{ written: number; names: string[] }> {
    return this.#sessions.cookieImport(id, cookies);
  }
  cookieClear(id: string, filter: CookieFilter = {}): Promise<{ removed: number }> {
    return this.#sessions.cookieClear(id, filter);
  }

  // ── 环境生命周期与分组配置 ─────────────────────────────────────────

  list(): Environment[] {
    return this.#store.list().map((env) => this.#decorate(env));
  }
  get(id: string): Environment | undefined {
    const env = this.#store.get(id);
    return env ? this.#decorate(env) : undefined;
  }
  create(input: {
    id: string;
    name?: string;
    proxy?: string | null;
    startUrl?: string;
    headed?: boolean;
    groupId?: string | null;
    operationId?: string;
    createdBy?: Creator;
  }): Environment {
    const groupId = typeof input.groupId === 'string' && input.groupId.trim() ? input.groupId.trim() : undefined;
    const operationId =
      typeof input.operationId === 'string' && input.operationId.trim() ? input.operationId.trim() : undefined;
    const created = this.#withWorkspaceHints([{ kind: 'env', envId: input.id, reason: 'env:create' }], () =>
      this.#lifecycle.create({
        id: input.id,
        name: input.name,
        proxy: input.proxy,
        startUrl: input.startUrl,
        headed: input.headed,
        groupId,
        operationId,
        createdBy: input.createdBy,
      }),
    );
    if (created.id !== input.id) {
      this.#emitWorkspaceHints([{ kind: 'env', envId: created.id, reason: 'env:create' }]);
    }
    return created;
  }
  remove(id: string): Promise<void> {
    return this.#lifecycle.remove(id);
  }
  update(id: string, patch: EnvironmentPatch): Promise<Environment> {
    return this.#lifecycle.update(id, patch);
  }
  updateByPlugin(
    id: string,
    pluginId: string,
    patch: { proxy?: string | null; trustedCa?: string | null },
  ): Promise<Environment> {
    return this.#lifecycle.updateByPlugin(id, pluginId, patch);
  }
  revertPluginManagedConfigs(pluginId: string): Promise<string[]> {
    return this.#lifecycle.revertPluginManagedConfigs(pluginId);
  }
  start(id: string): Promise<Environment> {
    return this.#lifecycle.start(id);
  }
  stop(id: string): void {
    this.#withEnvHint(id, 'env:stop', () => this.#lifecycle.stop(id));
  }
  hibernate(id: string, reason = 'manual', options?: { discardUnsaved?: boolean; trigger?: ReclaimTrigger }): boolean {
    return this.#withEnvHint(id, 'env:hibernate', () => this.#lifecycle.hibernate(id, reason, options));
  }
  hibernateWithGuard(
    id: string,
    reason = 'manual',
    options: { discardUnsaved?: boolean; confirmToken?: string } = {},
  ): HibernateGuardResult {
    return this.#withEnvHint(id, 'env:hibernate', () => this.#lifecycle.hibernateWithGuard(id, reason, options));
  }
  hibernateBackground(reason = 'manual-batch'): string[] {
    return this.#lifecycle.hibernateBackground(reason);
  }
  wake(id: string): boolean {
    return this.#lifecycle.wake(id);
  }
  /** 零载荷：按 webContents.id 标记所属受管标签存在未提交编辑（忽略非受管发送方）。 */
  markWebContentsEdited(wcId: number): boolean {
    for (const [, spaces] of this.#lifecycle.allSpacesEntries()) {
      for (const space of SPACE_IDS) {
        if (spaces[space].markEditedByWebContentsId(wcId)) return true;
      }
    }
    return false;
  }
  /** 标记指定环境标签存在未提交编辑（供自动化写入 / 秘密填充调用）。 */
  markTabEdited(id: string, space: SpaceId, ref?: TabRef): boolean {
    const manager = this.#lifecycle.spaceManager(id, space);
    if (!manager) return false;
    const tabId = ref !== undefined ? manager.resolveRef(ref) : manager.activeId;
    if (!tabId) return false;
    return manager.markEdited(tabId);
  }
  beginCommand(id: string): void {
    this.#inFlightCommands.set(id, (this.#inFlightCommands.get(id) ?? 0) + 1);
  }
  endCommand(id: string): void {
    const next = (this.#inFlightCommands.get(id) ?? 0) - 1;
    if (next <= 0) this.#inFlightCommands.delete(id);
    else this.#inFlightCommands.set(id, next);
  }
  reconfigureStats(): Readonly<{ lifecycle: number; capacity: number; lease: number; views: number }> {
    return { ...this.#reconfigStats };
  }
  resolvedSettings(): ResolvedEffectiveSettings {
    return this.#resolvedSettings;
  }
  async clearCache(id: string): Promise<{ ok: boolean }> {
    const ok = await this.#sessions.clearCache(id);
    if (ok) {
      this.#store.record(makeEvent('env.cacheCleared', `${id} 清理 HTTP 缓存（保留登录态）`, 'human', id));
    }
    return { ok };
  }
  async clearAllCaches(): Promise<{ cleared: number }> {
    const cleared = await this.#sessions.clearAllCaches();
    if (cleared > 0) {
      this.#store.record(makeEvent('system.cacheCleared', `批量清理 ${cleared} 个环境的 HTTP 缓存`, 'human'));
    }
    return { cleared };
  }
  memoryInputs(): { environments: RawEnvProcessInfo[]; shellProcesses: RawShellProcessInfo[] } {
    this.#leases.pruneExpiredLeases();
    const environments: RawEnvProcessInfo[] = this.#store.list().map((env) => {
      const spaces = this.#lifecycle.spacesFor(env.id);
      const status = deriveEnvironmentStatus(this.#lifecycle.phaseOf(env.id));
      const tabs = spaces ? SPACE_IDS.flatMap((space) => spaces[space].tabProcessMetrics()) : [];
      const idleSeconds = this.#lifecycle.idleSecondsOf(env.id);
      return {
        id: env.id,
        name: env.name,
        status,
        idleSeconds,
        pinned: this.#lifecycle.isPinned(env.id),
        protectedReason: this.#lifecycle.protectionReasonOf(env.id),
        tabs,
      };
    });
    return {
      environments,
      shellProcesses: this.#leases.shieldProcessInfos(),
    };
  }
  reclaimIdleShield(idleMs = 0): number {
    return this.#leases.reclaimIdleShield(idleMs);
  }
  isDormant(id: string): boolean {
    return this.#lifecycle.isDormant(id);
  }
  shutdown(): void {
    this.#leases.dispose();
    this.#lifecycle.shutdown();
    this.#sessions.dispose();
  }
  hasRunningEnvironments(): boolean {
    return this.#lifecycle.hasRunningEnvironments();
  }
  restoreRunning(ids: string[], selected?: string): Promise<string[]> {
    return this.#lifecycle.restoreRunning(ids, selected);
  }
  get maxRunning(): number {
    return this.#lifecycle.maxRunning;
  }
  get selected(): string | undefined {
    return this.#views.selected;
  }

  listGroups(): Group[] {
    return this.#store.listGroups();
  }
  createGroup(input: { id?: string; name: string }): Group {
    const group = this.#store.createGroup(input);
    this.#recordAndNotify('group.created', `group ${group.name} created`, undefined, [
      { kind: 'group', groupId: group.id, reason: 'group:create' },
    ]);
    return group;
  }
  renameGroup(id: string, name: string): Group {
    const group = this.#store.renameGroup(id, name);
    this.#recordAndNotify('group.renamed', `group ${id} renamed to ${group.name}`, undefined, [
      { kind: 'group', groupId: id, reason: 'group:rename' },
    ]);
    return group;
  }
  setGroupCollapsed(id: string, collapsed: boolean): Group {
    const group = this.#store.setGroupCollapsed(id, collapsed);
    this.#emitWorkspaceHints([{ kind: 'group', groupId: id, reason: 'group:collapse' }]);
    return group;
  }
  removeGroup(id: string): { detached: number } {
    const detachedIds = this.#store
      .list()
      .filter((env) => env.groupId === id)
      .map((env) => env.id);
    const result = this.#store.removeGroup(id);
    this.#recordAndNotify(
      'group.removed',
      `group ${id} removed, ${result.detached} environment(s) detached`,
      undefined,
      [
        { kind: 'groupRemoved', groupId: id, reason: 'group:remove' },
        ...detachedIds.map((envId): WorkspaceChangeHint => ({ kind: 'env', envId, reason: 'group:remove' })),
      ],
    );
    return result;
  }
  reorderGroups(orderedIds: string[]): void {
    this.#store.reorderGroups(orderedIds);
    this.#emitWorkspaceHints(
      orderedIds.map((groupId): WorkspaceChangeHint => ({ kind: 'group', groupId, reason: 'group:reorder' })),
    );
  }
  moveToGroup(environmentId: string, groupId: string | undefined): Environment {
    const moved = this.#store.moveToGroup(environmentId, groupId);
    this.#recordAndNotify(
      'environment.moved',
      `environment ${environmentId} moved to ${groupId ?? '未分组'}`,
      environmentId,
      [{ kind: 'env', envId: environmentId, reason: 'env:moveToGroup' }],
    );
    return this.#decorate(moved);
  }
  /** 原子切换单环境固定态并推送增量 `env.isPinned`。 */
  setEnvPinned(environmentId: string, pinned: boolean): Environment {
    const existing = this.#store.get(environmentId);
    if (!existing) throw Object.assign(new Error(`environment ${environmentId} not found`), { code: 'ENV_NOT_FOUND' });
    const next = this.#store.setEnvPinned(environmentId, pinned);
    this.#resolvedSettings = resolveEffectiveSettings(next, this.#startupEnv);
    this.#lifecycle.setLimits({ pinnedEnvIds: next.pinnedEnvIds });
    this.#recordAndNotify(
      'environment.pinned',
      `environment ${environmentId} ${pinned ? 'pinned' : 'unpinned'}`,
      environmentId,
      [{ kind: 'env', envId: environmentId, reason: 'env:setPinned' }],
    );
    return this.#decorate(existing);
  }
  reorderEnvironments(groupId: string | undefined, orderedIds: string[]): void {
    this.#store.reorderEnvironments(groupId, orderedIds);
    this.#emitWorkspaceHints(
      orderedIds.map((envId): WorkspaceChangeHint => ({ kind: 'env', envId, reason: 'env:reorder' })),
    );
  }

  // ── 控制权与输入就绪 ───────────────────────────────────────────────

  acquire(
    id: string,
    owner: 'agent' | 'human',
    label?: string,
    space: SpaceId = 'agent',
    existingLeaseId?: string,
  ): LeaseHandle {
    return this.#leases.acquire(id, owner, label, space, existingLeaseId);
  }
  async acquireWithApproval(
    id: string,
    label?: string,
    space: SpaceId = 'agent',
    existingLeaseId?: string,
    options: { waitForApproval?: boolean; approvalTimeoutMs?: number; action?: string } = {},
  ): Promise<LeaseHandle> {
    try {
      return this.#leases.acquire(id, 'agent', label, space, existingLeaseId);
    } catch (error) {
      const err = error as Error & { code?: string; reason?: string };
      const shouldWait =
        Boolean(options.waitForApproval) &&
        space === 'agent' &&
        err.code === 'ENV_BUSY' &&
        err.reason === 'user_takeover' &&
        this.#leases.controlMode(id) === 'ask';
      if (!shouldWait) throw error;
      await this.#leases.waitForControlApproval(
        id,
        { label, action: options.action ?? '申请控制 Agent 空间' },
        options.approvalTimeoutMs,
      );
      return this.#leases.acquire(id, 'agent', label, space, existingLeaseId);
    }
  }
  release(
    id: string,
    leaseId: string,
    actor: 'agent' | 'human' = 'agent',
    options?: { keepSession?: boolean; sessionId?: string },
  ): ReleaseLeaseResult {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:lease' }], () =>
      this.#leases.release(id, leaseId, actor, options),
    );
  }
  finishAgentSession(
    id: string,
    actor: 'agent' | 'human' = 'agent',
    options?: { sessionId?: string; leaseId?: string },
  ): FinishSessionResult {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:lease' }], () =>
      this.#leases.finishAgentSession(id, actor, options),
    );
  }
  controlSummary(id: string): ControlSummary {
    return this.#leases.controlSummary(id);
  }
  approveAgentControl(id: string): { approved: boolean } {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:lease' }], () =>
      this.#leases.approveAgentControl(id),
    );
  }
  rejectAgentControl(id: string): { rejected: boolean } {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:lease' }], () =>
      this.#leases.rejectAgentControl(id),
    );
  }
  /**
   * 运行离线双空间协作演示：
   * - Person 打开 `warren://demo?role=person`；
   * - Agent 通过与外部 CLI 完全同源的 `LeaseCoordinator.acquire` + `BrowserController`
   *   在 Agent Space 打开 `warren://demo?role=agent` 完成可见无害标记，并释放瞬时写锁保留托管会话。
   */
  async runOnboardingDemo(options: { envId?: string } = {}): Promise<{
    envId: string;
    personUrl: string;
    agentUrl: string;
    sessionId?: string;
  }> {
    const envId = options.envId?.trim() ? validateNewEnvironmentId(options.envId.trim()) : ONBOARDING_DEMO_ENV_ID;
    const existing = this.get(envId);
    let createdFresh = false;
    if (existing) {
      const isDemo =
        this.#demoEnvIds.has(envId) || (envId === ONBOARDING_DEMO_ENV_ID && existing.name === ONBOARDING_DEMO_ENV_NAME);
      if (!isDemo) {
        throw Object.assign(new Error(`环境 ${envId} 不是协作演示环境，请改用其他演示标识`), {
          code: 'BAD_REQUEST',
        });
      }
      this.#demoEnvIds.add(envId);
    } else {
      this.create({
        id: envId,
        name: ONBOARDING_DEMO_ENV_NAME,
        headed: true,
        createdBy: 'human',
      });
      this.#demoEnvIds.add(envId);
      createdFresh = true;
    }

    const personUrl = demoUrl(envId, 'person');
    const agentUrl = demoUrl(envId, 'agent');
    try {
      if (this.isDormant(envId)) {
        this.wake(envId);
        await this.ensureNetworkSynced(envId);
      } else if (!this.#lifecycle.isRunning(envId)) {
        await this.start(envId);
      }

      this.#views.select(envId, 'person');
      this.#views.humanNavigate(envId, { kind: 'goto', url: personUrl }, 'person');

      const lease = await this.acquireWithApproval(envId, 'Warren 协作示例', 'agent', undefined, {
        waitForApproval: true,
        action: '运行协作沙盘示例',
      });
      try {
        await this.withInputContext(envId, 'agent', undefined, async () => {
          const controller = this.controllerFor(envId, undefined, 'agent');
          await controller.navigate(agentUrl);
          this.#leases.recordAgentActivity(envId, '打开协作示例页', { tone: 'info' });
          await controller.fill({ kind: 'selector', selector: '#demo-task-note' }, '示例：已由 Agent 自动整理');
          this.#leases.recordAgentActivity(envId, '填写任务备注', { tone: 'info' });
          await controller.check({ kind: 'selector', selector: '#demo-step-check' });
          await controller.click({ kind: 'selector', selector: '#demo-mark-done' });
          this.#leases.recordAgentActivity(envId, '标记示例任务完成', { tone: 'success' });
        });
      } finally {
        this.#leases.release(envId, lease.leaseId, 'agent', {
          keepSession: true,
          ...(lease.sessionId ? { sessionId: lease.sessionId } : {}),
        });
      }

      return {
        envId,
        personUrl,
        agentUrl,
        ...(lease.sessionId ? { sessionId: lease.sessionId } : {}),
      };
    } catch (error) {
      if (createdFresh) {
        try {
          this.stop(envId);
        } catch {
          // 半启动环境可能尚未进入 running
        }
        try {
          await this.remove(envId);
        } catch {
          // 回滚清理失败不覆盖原始错误
        }
        this.#demoEnvIds.delete(envId);
      }
      throw error;
    }
  }
  /** 安全清理演示环境：仅允许删除带演示标记的环境，绝不误删用户环境。 */
  async cleanupOnboardingDemo(envId = ONBOARDING_DEMO_ENV_ID): Promise<{ removed: boolean; envId: string }> {
    const targetId = envId.trim() || ONBOARDING_DEMO_ENV_ID;
    const existing = this.get(targetId);
    if (!existing) {
      this.#demoEnvIds.delete(targetId);
      return { removed: false, envId: targetId };
    }
    const isDemo =
      this.#demoEnvIds.has(targetId) ||
      (targetId === ONBOARDING_DEMO_ENV_ID && existing.name === ONBOARDING_DEMO_ENV_NAME);
    if (!isDemo) {
      throw Object.assign(new Error(`拒绝清理非演示环境 ${targetId}`), { code: 'BAD_REQUEST' });
    }
    await this.remove(targetId);
    this.#demoEnvIds.delete(targetId);
    return { removed: true, envId: targetId };
  }
  takeover(id: string, label = 'human', space: SpaceId = 'agent'): LeaseHandle {
    return this.#withWorkspaceHints([{ kind: 'env', envId: id, reason: 'env:lease' }], () =>
      this.#leases.takeover(id, label, space),
    );
  }
  ensureOperable(id: string, space: SpaceId = 'agent'): boolean {
    return this.#leases.ensureOperable(id, space);
  }
  detachOperable(id: string, space: SpaceId = 'agent'): void {
    this.#leases.detachOperable(id, space);
  }
  assertInputOnScreen(id: string, space: SpaceId = 'agent'): void {
    this.#leases.assertInputOnScreen(id, space);
  }
  prepareBackgroundInput(id: string, space: SpaceId = 'agent'): Promise<boolean> {
    return this.#leases.prepareBackgroundInput(id, space);
  }
  clearBackgroundInput(id: string, space: SpaceId = 'agent'): Promise<void> {
    return this.#leases.clearBackgroundInput(id, space);
  }
  withInputContext<T>(id: string, space: SpaceId, tab: TabRef | undefined, fn: () => Promise<T>): Promise<T> {
    this.beginCommand(id);
    return this.#leases.withInputContext(id, space, tab, fn).finally(() => this.endCommand(id));
  }
  withScreenshotContext<T>(id: string, space: SpaceId = 'agent', fn: () => Promise<T>, tab?: TabRef): Promise<T> {
    this.beginCommand(id);
    return this.#leases.withScreenshotContext(id, space, fn, tab).finally(() => this.endCommand(id));
  }
  assertWritable(id: string, leaseId?: string, space: SpaceId = 'agent'): LeaseHandle {
    return this.#leases.assertWritable(id, leaseId, space);
  }
  renew(id: string, leaseId: string): LeaseHandle {
    return this.#leases.renew(id, leaseId);
  }
  assertActiveTab(id: string, ref?: TabRef, space: SpaceId = 'agent'): void {
    this.#leases.assertActiveTab(id, ref, space);
  }
  hasActiveAgentLease(): boolean {
    return this.#leases.hasActiveAgentLease();
  }

  /** 同步透明护盾与 DevTools 分割手柄主题（暗色 / 浅色）。 */
  setShieldTheme(theme: ShieldTheme): void {
    this.#leases.setShieldTheme(theme);
    this.#views.setDevToolsTheme(theme);
  }

  /** 同步原生 Agent 灵动岛避让锚点（底部检查器展开时平移至右上角紧凑条）。 */
  setShieldDockAnchor(anchor: ShieldDockAnchor): void {
    this.#leases.setShieldDockAnchor(anchor);
  }

  /** 按有效值差异精确同步运行期协作者；仅改主题/皮肤等无关字段时零重配调度与租约。 */
  applySettings(
    settings: AppSettings,
    options: { respectEnvOverrides?: boolean; force?: boolean; lruEvictActionExplicit?: boolean } = {},
  ): void {
    const useEnv = options.respectEnvOverrides !== false;
    const prevResolved = this.#resolvedSettings;
    const nextResolved = resolveEffectiveSettings(settings, useEnv ? this.#startupEnv : {});
    const diff = diffEffectiveSettings(prevResolved, nextResolved);
    const prev = prevResolved.effective;
    const next = nextResolved.effective;
    this.#resolvedSettings = nextResolved;

    const lifecyclePatchChanged =
      diff.maxRunningChanged ||
      diff.idleMsChanged ||
      diff.pinnedChanged ||
      Boolean(options.lruEvictActionExplicit) ||
      prev.tabSleepMinutes !== next.tabSleepMinutes ||
      prev.lazyRestoreTabs !== next.lazyRestoreTabs ||
      prev.throttleBackgroundTabs !== next.throttleBackgroundTabs ||
      prev.lruEvictAction !== next.lruEvictAction;

    if (options.force || lifecyclePatchChanged) {
      this.#reconfigStats.lifecycle += 1;
      if (options.force || diff.maxRunningChanged) this.#reconfigStats.capacity += 1;
      this.#lifecycle.setLimits({
        ...(options.force || diff.maxRunningChanged ? { maxRunning: nextResolved.effectiveMaxRunning } : {}),
        ...(options.force || diff.idleMsChanged ? { idleMs: nextResolved.effectiveIdleMs } : {}),
        ...(options.force || prev.tabSleepMinutes !== next.tabSleepMinutes
          ? { tabSleepMinutes: next.tabSleepMinutes }
          : {}),
        ...(options.force || prev.lazyRestoreTabs !== next.lazyRestoreTabs
          ? { lazyRestoreTabs: next.lazyRestoreTabs }
          : {}),
        ...(options.force || prev.throttleBackgroundTabs !== next.throttleBackgroundTabs
          ? { throttleBackgroundTabs: next.throttleBackgroundTabs }
          : {}),
        ...(options.force || options.lruEvictActionExplicit || prev.lruEvictAction !== next.lruEvictAction
          ? { lruEvictAction: next.lruEvictAction }
          : {}),
        ...(options.force || diff.pinnedChanged ? { pinnedEnvIds: next.pinnedEnvIds } : {}),
      });
    }

    if (options.force || diff.leaseTtlMsChanged || diff.approvalChanged) {
      this.#reconfigStats.lease += 1;
      if (options.force || diff.leaseTtlMsChanged) {
        this.#leases.setLeaseTtlMs(nextResolved.effectiveLeaseTtlMs);
      }
    }
    if (options.force || prev.showControlPill !== next.showControlPill) {
      if (next.showControlPill !== undefined) {
        this.#leases.setShowControlPill(next.showControlPill);
      }
    }

    const viewsChanged =
      prev.devtoolsDefaultDock !== next.devtoolsDefaultDock ||
      prev.devtoolsDefaultViewport !== next.devtoolsDefaultViewport ||
      prev.pageBorderRadius !== next.pageBorderRadius ||
      prev.devtoolsRightSize !== next.devtoolsRightSize ||
      prev.devtoolsBottomSize !== next.devtoolsBottomSize;
    if (options.force || viewsChanged) {
      this.#reconfigStats.views += 1;
      this.#views.setDefaultPreferences({
        dock: next.devtoolsDefaultDock,
        defaultViewport: next.devtoolsDefaultViewport,
        pageBorderRadius: next.pageBorderRadius,
        devtoolsRightSize: next.devtoolsRightSize,
        devtoolsBottomSize: next.devtoolsBottomSize,
      });
    }
  }

  /** 在环境独立 Session 下以离屏隐藏并发池读取多条 URL（不干扰当前 Tab）。 */
  readUrlsBatch(id: string, urls: readonly string[], options: BatchReadOptions = {}): Promise<BatchReadResult> {
    return readUrlsConcurrently(urls, options, () => this.#sessions.openOffscreenReaderPage(id));
  }

  /** 在环境独立 Session 下直接发起同环境登录态只读 GET（供 Saved Flow 跨 Tab 后台安全复跑）。 */
  fetchInEnvSession(id: string, url: string, opts: { method?: string; headers?: Record<string, string> } = {}) {
    return this.#sessions.fetchInSession(id, url, opts);
  }

  /** 同步 O(1) 判断当前环境 Session 是否已完成代理与 CA 同步。 */
  isNetworkSynced(id: string): boolean {
    return this.#sessions.isNetworkSynced(id);
  }

  /** 确保目标环境 Session 的代理与 CA 同步队列已完成。 */
  ensureNetworkSynced(id: string): Promise<void> {
    return this.#sessions.ensureNetworkSynced(id);
  }

  /** 插件 `host.net.fetch` 受控代理会话请求（PB2 / H5）。 */
  pluginFetchInProxySession(
    id: string,
    request: { url: string; method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
  ) {
    return this.#sessions.pluginFetchInProxySession(id, request);
  }

  /** 返回当前接管指定环境 `proxy` 的插件 ID（供 PB2 回环代理归属校验使用，不外泄至前端）。 */
  proxyOwnerOf(id: string): string | undefined {
    return this.#store.configFor(id)?.proxyOwnerPlugin;
  }

  // ── 内部装配 ───────────────────────────────────────────────────────
  #emitChange = (): void => this.#emitWorkspaceHints(this.#activeWorkspaceHints ?? []);

  #emitWorkspaceHints(hints: ReadonlyArray<WorkspaceChangeHint>): void {
    const onWs = this.#options.onWorkspaceChange;
    if (!onWs) return this.#onChange();
    if (hints.length === 0) return onWs({ kind: 'all' });
    for (const hint of hints) onWs(hint);
  }

  #withEnvHint<T>(id: string, reason: string, fn: () => T): T {
    const hints: WorkspaceChangeHint[] = [{ kind: 'env', envId: id, reason }];
    if (this.#views.selected === id) hints.push({ kind: 'selection', reason });
    return this.#withWorkspaceHints(hints, fn);
  }

  #withWorkspaceHints<T>(hints: WorkspaceChangeHint[], fn: () => T): T {
    const prev = this.#activeWorkspaceHints;
    this.#activeWorkspaceHints = hints;
    try {
      return fn();
    } finally {
      this.#activeWorkspaceHints = prev;
    }
  }

  #recordAndNotify(
    type: string,
    message: string,
    environmentId?: string,
    hints?: ReadonlyArray<WorkspaceChangeHint>,
  ): void {
    this.#store.record(makeEvent(type, message, 'human', environmentId));
    if (hints) this.#emitWorkspaceHints(hints);
    else this.#emitChange();
  }

  #emitBusEvent(type: PluginBusEventType, environmentId: string, payload: Record<string, unknown>): void {
    const listener = this.#options.onBusEvent;
    if (!listener) return;
    try {
      listener({ type, environmentId, at: new Date().toISOString(), payload });
    } catch {
      // 事件订阅方抛错不能破坏主流程
    }
  }

  #spaceStates(id: string): EnvironmentSpace[] {
    const spaces = this.#lifecycle.spacesFor(id);
    if (!spaces) return [];
    const agentSession = this.#leases.agentSession(id);
    return SPACE_IDS.map((space) => {
      const manager = spaces[space];
      return {
        id: space,
        label: spaceLabel(space),
        owner: this.#leases.spaceOwner(id, space),
        ...(space === 'agent' && agentSession ? { agentSession } : {}),
        tabs: manager.list(),
        activeTabId: manager.activeId,
      };
    });
  }

  #decorate(env: Environment): Environment {
    const lease = this.#leases.liveLease(env.id);
    const agentSession = this.#leases.agentSession(env.id);
    const spaces = this.#lifecycle.spacesFor(env.id);
    const runtime = this.#lifecycle.runtimeOf(env.id);
    const activeSpaceId = spaces?.active ?? 'person';
    const tabs = spaces?.[activeSpaceId];
    const active = tabs?.activeState?.() ?? tabs?.active()?.state;
    return {
      ...env,
      status: deriveEnvironmentStatus(runtime.phase),
      runtime,
      isPinned: this.#lifecycle.isPinned(env.id),
      editDirtiness: this.#lifecycle.editDirtinessOf(env.id),
      owner: lease ? lease.owner : this.#leases.isHumanTakeover(env.id) ? 'human' : 'none',
      leaseId: lease?.leaseId,
      leaseLabel: lease?.label ?? agentSession?.label,
      leaseExpiresAt: lease?.expiresAt,
      ...(agentSession ? { agentSession } : {}),
      controlSummary: this.#leases.controlSummary(env.id),
      currentUrl: active?.url || env.currentUrl,
      title: active?.title || env.title,
      error: active?.error,
      tabs: tabs?.list(),
      activeTabId: tabs?.activeId,
      activeSpaceId,
      spaces: this.#spaceStates(env.id),
    };
  }
}
