import type { BrowserWindow } from 'electron';
import type { BrowserController } from './browser/controller.ts';
import type { CookieFilter, CookieInput } from './browser/cookies.ts';
import { readUrlsConcurrently, type BatchReadOptions, type BatchReadResult } from './browser/ops/batch-reader.ts';
import {
  captureStartupEnvSnapshot,
  resolveEffectiveSettings,
  type StartupEnvSnapshot,
} from './domain/effective-settings.ts';
import { makeEvent, type EnvironmentPatch } from './domain/environment.ts';
import type { ReclaimTrigger } from './domain/reclaim-policy.ts';
import { buildMemoryInputs, decorateEnvironment } from './env/env-projection.ts';
import { ONBOARDING_DEMO_ENV_ID } from './demo-page.ts';
import { createEnvCollaborators } from './env/env-collaborator-wiring.ts';
import { EnvGroupOps } from './env/env-group-ops.ts';
import type {
  FinishSessionResult,
  LeaseCoordinator,
  LeaseHandle,
  ReleaseLeaseResult,
} from './env/lease-coordinator.ts';
import { SPACE_IDS, type EnvLifecycle, type HibernateGuardResult } from './env/lifecycle.ts';
import { cleanupOnboardingDemoFlow, runOnboardingDemoFlow, type OnboardingDemoHost } from './env/onboarding-demo.ts';
import type { WindowSurfaceTargetLike } from './env/preview-capture-queue.ts';
import type { EnvSessionFactory } from './env/session-factory.ts';
import { applyEffectiveSettings, type ApplySettingsOptions } from './env/settings-applier.ts';
import type { EnvViewCoordinator } from './env/view-coordinator.ts';
import type { ShieldTheme } from './input-shield.ts';
import type { Store } from './store.ts';
import type { TabListItem } from './tabs.ts';
import type { ConsoleEntry, NetworkEntry } from './telemetry.ts';
import type { WindowLayerManager } from './ui/layer-manager.ts';
import { validateNavigationUrl } from '../shared/validation.ts';
import type {
  AppSettings,
  BrowserShortcut,
  ControlSummary,
  CookieSummary,
  Creator,
  DevToolsDockMode,
  DownloadItemInfo,
  Environment,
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
  onProxyUpdated?: (envId: string) => void;
}

export class EnvironmentManager {
  #store: Store;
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
  #groups: EnvGroupOps;
  #activeWorkspaceHints?: WorkspaceChangeHint[];

  constructor(store: Store, window: BrowserWindow, onChange: () => void, options: EnvironmentManagerOptions = {}) {
    this.#store = store;
    this.#onChange = onChange;
    this.#options = options;
    this.#startupEnv = options.startupEnv ?? captureStartupEnvSnapshot(process.env);
    this.#resolvedSettings = resolveEffectiveSettings(this.#store.appSettings(), this.#startupEnv);

    const collaborators = createEnvCollaborators({
      store,
      window,
      layers: options.layers,
      startupEnv: this.#startupEnv,
      getResolvedSettings: () => this.#resolvedSettings,
      monoNow: options.monoNow,
      getEnvironment: (id) => this.get(id),
      decorate: (env) => this.#decorate(env),
      inFlightCommands: (id) => this.#inFlightCommands.get(id) ?? 0,
      emitChange: this.#emitChange,
      emitBusEvent: (type, envId, payload) => this.#emitBusEvent(type, envId, payload),
      onDomainPrefsChanged: options.onDomainPrefsChanged,
      onPagePrefsChanged: options.onPagePrefsChanged,
      onTargetUrl: options.onTargetUrl,
      onFindResult: options.onFindResult,
      onSurfaceStateChange: options.onSurfaceStateChange,
      onDownloadsChanged: options.onDownloadsChanged,
      onPluginShortcutInput: options.onPluginShortcutInput,
      onProxyUpdated: options.onProxyUpdated,
    });
    this.#sessions = collaborators.sessions;
    this.#views = collaborators.views;
    this.#leases = collaborators.leases;
    this.#lifecycle = collaborators.lifecycle;
    this.#groups = new EnvGroupOps({
      store,
      recordAndNotify: (type, message, envId, hints) => this.#recordAndNotify(type, message, envId, hints),
      emitWorkspaceHints: (hints) => this.#emitWorkspaceHints(hints),
      decorate: (env) => this.#decorate(env),
      onPinnedUpdated: (next) => {
        this.#resolvedSettings = resolveEffectiveSettings(next, this.#startupEnv);
        this.#lifecycle.setLimits({ pinnedEnvIds: next.pinnedEnvIds });
      },
    });
  }

  // ── 视图、标签、窗口与导航 ─────────────────────────────────────────

  envIdForSession(ses: Electron.Session): string | undefined {
    return this.#sessions.envIdForSession(ses);
  }

  effectiveProxyFor(id: string): string | undefined {
    return this.#sessions.effectiveProxyFor(id);
  }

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
    if (prev && prev !== id) hints.push({ kind: 'env', envId: prev, reason: 'env:select' });
    this.#withWorkspaceHints(hints, () => this.#views.select(id, space));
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
  revertPluginManagedConfigs(pluginId: string, envIds?: ReadonlyArray<string>): Promise<string[]> {
    return this.#lifecycle.revertPluginManagedConfigs(pluginId, envIds);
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
    return tabId ? manager.markEdited(tabId) : false;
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
    if (ok) this.#store.record(makeEvent('env.cacheCleared', `${id} 清理 HTTP 缓存（保留登录态）`, 'human', id));
    return { ok };
  }
  async clearAllCaches(): Promise<{ cleared: number }> {
    const cleared = await this.#sessions.clearAllCaches();
    if (cleared > 0)
      this.#store.record(makeEvent('system.cacheCleared', `批量清理 ${cleared} 个环境的 HTTP 缓存`, 'human'));
    return { cleared };
  }
  memoryInputs() {
    return buildMemoryInputs(this.#store.list(), this.#lifecycle, this.#leases);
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
    return this.#groups.listGroups();
  }
  createGroup(input: { id?: string; name: string }): Group {
    return this.#groups.createGroup(input);
  }
  renameGroup(id: string, name: string): Group {
    return this.#groups.renameGroup(id, name);
  }
  setGroupCollapsed(id: string, collapsed: boolean): Group {
    return this.#groups.setGroupCollapsed(id, collapsed);
  }
  removeGroup(id: string): { detached: number } {
    return this.#groups.removeGroup(id);
  }
  reorderGroups(orderedIds: string[]): void {
    this.#groups.reorderGroups(orderedIds);
  }
  moveToGroup(environmentId: string, groupId: string | undefined): Environment {
    return this.#groups.moveToGroup(environmentId, groupId);
  }
  setEnvPinned(environmentId: string, pinned: boolean): Environment {
    return this.#groups.setEnvPinned(environmentId, pinned);
  }
  reorderEnvironments(groupId: string | undefined, orderedIds: string[]): void {
    this.#groups.reorderEnvironments(groupId, orderedIds);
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
  runOnboardingDemo(options: { envId?: string } = {}): Promise<{
    envId: string;
    personUrl: string;
    agentUrl: string;
    sessionId?: string;
  }> {
    return runOnboardingDemoFlow(this.#demoHost(), options);
  }
  cleanupOnboardingDemo(envId = ONBOARDING_DEMO_ENV_ID): Promise<{ removed: boolean; envId: string }> {
    return cleanupOnboardingDemoFlow(this.#demoHost(), envId);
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
  setShieldTheme(theme: ShieldTheme): void {
    this.#leases.setShieldTheme(theme);
    this.#views.setDevToolsTheme(theme);
  }
  setShieldDockAnchor(anchor: ShieldDockAnchor): void {
    this.#leases.setShieldDockAnchor(anchor);
  }
  applySettings(settings: AppSettings, options: ApplySettingsOptions = {}): void {
    this.#resolvedSettings = applyEffectiveSettings(
      this.#resolvedSettings,
      settings,
      this.#startupEnv,
      {
        setLifecycleLimits: (patch) => this.#lifecycle.setLimits(patch),
        setLeaseTtlMs: (ttlMs) => this.#leases.setLeaseTtlMs(ttlMs),
        setShowControlPill: (show) => this.#leases.setShowControlPill(show),
        setViewDefaultPreferences: (prefs) => this.#views.setDefaultPreferences(prefs),
      },
      this.#reconfigStats,
      options,
    );
  }
  readUrlsBatch(id: string, urls: readonly string[], options: BatchReadOptions = {}): Promise<BatchReadResult> {
    return readUrlsConcurrently(urls, options, () => this.#sessions.openOffscreenReaderPage(id));
  }
  fetchInEnvSession(id: string, url: string, opts: { method?: string; headers?: Record<string, string> } = {}) {
    return this.#sessions.fetchInSession(id, url, opts);
  }
  isNetworkSynced(id: string): boolean {
    return this.#sessions.isNetworkSynced(id);
  }
  ensureNetworkSynced(id: string): Promise<void> {
    return this.#sessions.ensureNetworkSynced(id);
  }
  pluginFetchInProxySession(
    id: string,
    request: { url: string; method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
  ) {
    return this.#sessions.pluginFetchInProxySession(id, request);
  }
  proxyOwnerOf(id: string): string | undefined {
    return this.#store.configFor(id)?.proxyOwnerPlugin;
  }

  // ── 内部装配 ───────────────────────────────────────────────────────
  #demoHost(): OnboardingDemoHost {
    return {
      demoEnvIds: this.#demoEnvIds,
      get: (id) => this.get(id),
      create: (input) => this.create(input),
      isDormant: (id) => this.isDormant(id),
      isRunning: (id) => this.#lifecycle.isRunning(id),
      wake: (id) => this.wake(id),
      ensureNetworkSynced: (id) => this.ensureNetworkSynced(id),
      start: (id) => this.start(id),
      stop: (id) => this.stop(id),
      remove: (id) => this.remove(id),
      select: (id, space) => this.#views.select(id, space),
      humanNavigate: (id, action, space) => {
        this.#views.humanNavigate(id, action, space);
      },
      acquireWithApproval: (id, label, space, existingLeaseId, options) =>
        this.acquireWithApproval(id, label, space, existingLeaseId, options),
      withInputContext: (id, space, tab, fn) => this.withInputContext(id, space, tab, fn),
      controllerFor: (id, ref, space) => this.controllerFor(id, ref, space),
      recordAgentActivity: (id, message, options) => this.#leases.recordAgentActivity(id, message, options),
      releaseLeaseKeepSession: (id, leaseId, sessionId) => {
        this.#leases.release(id, leaseId, 'agent', {
          keepSession: true,
          ...(sessionId ? { sessionId } : {}),
        });
      },
    };
  }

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
    } catch (err) {
      // 事件订阅方抛错不能破坏主流程
      console.warn('[environments] bus listener failed:', type, err instanceof Error ? err.message : String(err));
    }
  }

  #decorate(env: Environment): Environment {
    return decorateEnvironment(env, this.#lifecycle, this.#leases);
  }
}
