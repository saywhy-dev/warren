/**
 * `EnvironmentManager` 四大核心协作者（SessionFactory / ViewCoordinator / LeaseCoordinator / EnvLifecycle）装配器。
 */
import type { BrowserWindow } from 'electron';
import { wireDownloads } from '../browser/downloads.ts';
import type { StartupEnvSnapshot } from '../domain/effective-settings.ts';
import { makeEvent } from '../domain/environment.ts';
import { InputShield } from '../input-shield.ts';
import type { Store } from '../store.ts';
import { newTabUrl } from '../tabs.ts';
import type {
  Environment,
  FindInPageResult,
  PluginBusEventType,
  ResolvedEffectiveSettings,
  WindowSurfaceState,
} from '../../shared/types.ts';
import type { WindowLayerManager } from '../ui/layer-manager.ts';
import { LeaseCoordinator } from './lease-coordinator.ts';
import { EnvLifecycle } from './lifecycle.ts';
import { EnvSessionFactory } from './session-factory.ts';
import { EnvViewCoordinator } from './view-coordinator.ts';

export interface EnvCollaboratorWiringDeps {
  store: Store;
  window: BrowserWindow;
  layers?: WindowLayerManager;
  startupEnv: StartupEnvSnapshot;
  getResolvedSettings: () => ResolvedEffectiveSettings;
  monoNow?: () => number;
  getEnvironment: (id: string) => Environment | undefined;
  decorate: (env: Environment) => Environment;
  inFlightCommands: (id: string) => number;
  emitChange: () => void;
  emitBusEvent: (type: PluginBusEventType, envId: string, payload: Record<string, unknown>) => void;
  onDomainPrefsChanged?: (envId: string) => void;
  onPagePrefsChanged?: (envId?: string) => void;
  onTargetUrl?: (payload: { envId: string; url: string }) => void;
  onFindResult?: (result: FindInPageResult) => void;
  onSurfaceStateChange?: (state: WindowSurfaceState) => void;
  onDownloadsChanged?: () => void;
  onPluginShortcutInput?: (event: Electron.Event, input: Electron.Input) => boolean;
  onProxyUpdated?: (envId: string) => void;
}

export interface EnvCollaborators {
  sessions: EnvSessionFactory;
  views: EnvViewCoordinator;
  leases: LeaseCoordinator;
  lifecycle: EnvLifecycle;
}

export function createEnvCollaborators(deps: EnvCollaboratorWiringDeps): EnvCollaborators {
  const { store, window } = deps;
  const resolved = deps.getResolvedSettings();
  let views!: EnvViewCoordinator;
  let leases!: LeaseCoordinator;
  let lifecycle!: EnvLifecycle;

  const sessions = new EnvSessionFactory({
    store,
    onChange: deps.emitChange,
    hasActiveDownload: (id) => views.downloads(id).some((item) => item.state === 'progressing'),
    emitBusEvent: (type, envId, payload) => deps.emitBusEvent(type, envId, payload),
    onProxyUpdated: deps.onProxyUpdated,
  });

  views = new EnvViewCoordinator({
    window,
    layers: deps.layers,
    store,
    sessions,
    getLifecycle: () => lifecycle,
    getLeases: () => leases,
    onChange: deps.emitChange,
    onDomainPrefsChanged: deps.onDomainPrefsChanged,
    onPagePrefsChanged: deps.onPagePrefsChanged,
    onTargetUrl: deps.onTargetUrl,
    onFindResult: deps.onFindResult,
    onDevToolsSizeCommitted: (mode, size) => {
      store.setAppSettings(mode === 'right' ? { devtoolsRightSize: size } : { devtoolsBottomSize: size });
    },
    onSpaceLayoutModeChange: (mode) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('env:spaceLayoutMode', mode);
      }
    },
    onSurfaceStateChange: deps.onSurfaceStateChange,
    onPluginShortcutInput: (event, input) => Boolean(deps.onPluginShortcutInput?.(event, input)),
    emitBusEvent: (type, envId, payload) => deps.emitBusEvent(type, envId, payload),
  });

  leases = new LeaseCoordinator({
    getEnvironment: (id) => deps.getEnvironment(id),
    getConfig: (id) => store.configFor(id),
    getControlPolicy: () => store.appSettings().controlPolicy,
    getAccessMode: () => store.appSettings().accessMode ?? 'standard',
    getSpaceManager: (id, space) => lifecycle.spaceManager(id, space),
    getSelectedId: () => views.selected,
    getActiveSpace: (id) => lifecycle.activeSpaceOf(id),
    getViewVisible: () => views.viewVisible,
    getPageBounds: () => views.pageBounds(),
    isSpaceSplit: (id) => views.isSpaceSplit(id),
    getShieldBounds: (id) => views.shieldBounds(id),
    getViewportSize: () => views.viewport,
    selectSpaceView: (id, space) => views.select(id, space),
    restoreDisplayedFocus: (selected) => views.restoreDisplayedFocus(selected),
    touch: (id) => lifecycle.touch(id),
    recordEvent: (type, message, actor, envId) => store.record(makeEvent(type, message, actor, envId)),
    onChange: deps.emitChange,
    emitBusEvent: (type, envId, payload) => deps.emitBusEvent(type, envId, payload),
    createShield: (_id, onTakeover, onFinish, onOpenInspector) =>
      new InputShield({ layers: views.layers, onTakeover, onFinish, onOpenInspector }),
    onOpenInspector: (envId, tab) => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('shield:openInspector', { envId, tab });
      }
    },
    attachAndRaiseShield: (shield, bounds) => {
      const inputShield = shield as InputShield;
      inputShield.attach(window, bounds);
      inputShield.raise(window);
    },
    detachShield: (shield) => (shield as InputShield).detach(window),
    focusForInput: (id, space) => views.focusForInput(id, space),
    ensureRenderFocus: (id, space) => views.ensureRenderFocus(id, space),
    hasBackgroundHost: () => views.hasBackgroundHost(),
    onLeaseStateChanged: (id, active) => lifecycle.setLeaseActive(id, active),
    hasInFlightCommand: (id) => deps.inFlightCommands(id) > 0,
    leaseTtlMs: () => deps.getResolvedSettings().effectiveLeaseTtlMs,
  });

  lifecycle = new EnvLifecycle({
    store,
    startupEnv: deps.startupEnv,
    maxRunning: resolved.effectiveMaxRunning,
    idleMs: resolved.effectiveIdleMs,
    tabSleepMs: (resolved.effective.tabSleepMinutes ?? 0) * 60_000,
    lazyRestoreTabs: resolved.effective.lazyRestoreTabs,
    throttleBackgroundTabs: resolved.effective.throttleBackgroundTabs,
    lruEvictAction: resolved.effective.lruEvictAction,
    pinnedEnvIds: resolved.effective.pinnedEnvIds,
    monoNow: deps.monoNow,
    prepareSession: (id, config) => sessions.prepareSession(id, config),
    prepareWakeSession: (id, config) => sessions.prepareWakeSession(id, config),
    syncSessionNetwork: async (id, cfg, opts) => {
      await sessions.syncSessionNetwork(id, cfg, undefined, opts);
    },
    ensureNetworkSynced: (id) => sessions.ensureNetworkSynced(id),
    clearStorageData: (id) => sessions.clearStorageData(id),
    removeSession: (id, opts) => sessions.remove(id, opts),
    dropNet: (id) => sessions.drop(id),
    wireDownloads: (ses, id, pendingFor) =>
      wireDownloads(
        ses,
        id,
        pendingFor,
        (type, message) => store.record(makeEvent(type, message, 'system', id)),
        () => deps.onDownloadsChanged?.(),
      ),
    attachSessionTelemetry: (ses) => sessions.attachSessionTelemetry(ses),
    detachNet: (id) => sessions.detachNet(id),
    detachTelemetry: (id) => sessions.detachTelemetry(id),
    clearTelemetry: (id) => sessions.clearTelemetry(id),
    isNetBusy: (id) => sessions.isNetBusy(id),
    createSpaceManager: (id, space, ses, _trustedCa, pending) =>
      views.createSpaceManager(id, space, ses, () => sessions.trustedCaFor(id), pending),
    newTabUrl,
    decorate: deps.decorate,
    selectEnv: (id) => views.select(id),
    clearSelectedIf: (id) => views.clearSelectedIf(id),
    getSelectedId: () => views.selected,
    hasLiveLease: (id) => Boolean(leases.liveLease(id)),
    hasManagedSession: (id) => Boolean(leases.agentSession(id)?.active),
    inFlightCommands: (id) => deps.inFlightCommands(id),
    clearLeaseAndShield: (id) => {
      leases.clearEnv(id);
      views.clearEnvPresets(id);
      views.onEnvironmentStopped(id);
    },
    closeEnvDevTools: (spaces) => views.closeEnvDevTools(spaces),
    destroyAllDevTools: () => views.destroyAllDevTools(),
    onChange: deps.emitChange,
    onSweep: () => {
      const pruned = leases.pruneExpiredLeases();
      const inactiveChanged = leases.checkInactiveTransitions();
      if (pruned > 0 || inactiveChanged) deps.emitChange();
    },
    emitBusEvent: (type, envId, payload) => deps.emitBusEvent(type, envId, payload),
  });

  return { sessions, views, leases, lifecycle };
}
